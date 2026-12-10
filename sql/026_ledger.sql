-- 026_ledger.sql
-- Stage 6: the money ledger (PRD 5.8, section 6). Idempotent.
--
-- Every naira that belongs to a seller is a row in ledger_entries. Rows are insert-only: a correction is a new entry.
-- Amounts are signed integer kobo. A paid order posts two entries on the seller's side:
--   sale          +total  what the buyer paid for this order (goods plus any service fee the buyer carried)
--   platform_fee  -fee    the platform's cut, snapshotted on the order at checkout
-- so net = total - fee. Both carry
--   sale_day      the Africa/Lagos calendar day of the payment (the calendar groups by it, PRD 5.8.1)
--   available_at  payment time + the hold period (PRD 5.8: the countdown starts at charge.success)
-- A refund posts `refund` (-amount) and `refund_fee_reversal` (+ the platform fee on that share). While the sale is still
-- inside its hold the refund inherits the sale's available_at, so it eats the PENDING money first; afterwards it applies
-- at once, and if the seller already withdrew it the day goes negative and is recovered from later earnings.
--   upload_fee    +amount platform revenue (business_id null): the one-off publishing fee from Stage 4
-- Withdrawals (027) add payout, payout_fee, payout_fee_cost and their reversals.
--
-- Buckets, for an entry that is not linked to an active withdrawal:
--   pending       available_at is in the future
--   held          released, but its order has an open refund or is disputed
--   withdrawable  released and clear
-- The posting functions are idempotent (unique indexes below), so the webhook, the verify fallback and the repair job can all call them.

create table if not exists public.ledger_entries (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid references public.businesses (id) on delete restrict,
  kind          text not null check (kind in (
                  'sale', 'platform_fee', 'refund', 'refund_fee_reversal', 'upload_fee',
                  'payout', 'payout_fee', 'payout_fee_cost', 'payout_reversal', 'payout_fee_cost_reversal')),
  amount_kobo   bigint not null check (amount_kobo <> 0),
  order_id      uuid references public.orders (id) on delete restrict,
  payment_id    uuid references public.payments (id) on delete restrict,
  refund_id     uuid references public.refund_requests (id) on delete restrict,
  withdrawal_id uuid,                                   -- foreign key added in 027 once the table exists
  sale_day      date,
  available_at  timestamptz not null default now(),
  note          text check (note is null or char_length(note) <= 300),
  created_at    timestamptz not null default now(),
  constraint ledger_sign_chk check (
    (kind in ('sale', 'refund_fee_reversal', 'upload_fee', 'payout_reversal', 'payout_fee_cost_reversal') and amount_kobo > 0)
    or (kind in ('platform_fee', 'refund', 'payout', 'payout_fee', 'payout_fee_cost') and amount_kobo < 0)),
  constraint ledger_owner_chk check (
    (kind in ('upload_fee', 'payout_fee_cost', 'payout_fee_cost_reversal') and business_id is null)
    or (kind not in ('upload_fee', 'payout_fee_cost', 'payout_fee_cost_reversal') and business_id is not null)),
  constraint ledger_sale_day_chk check (kind not in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal') or (sale_day is not null and order_id is not null))
);

create unique index if not exists ledger_order_kind_uidx on public.ledger_entries (order_id, kind) where kind in ('sale', 'platform_fee');
create unique index if not exists ledger_refund_kind_uidx on public.ledger_entries (refund_id, kind) where refund_id is not null;
create unique index if not exists ledger_upload_fee_uidx on public.ledger_entries (payment_id) where kind = 'upload_fee';
create unique index if not exists ledger_withdrawal_kind_uidx on public.ledger_entries (withdrawal_id, kind) where withdrawal_id is not null;
create index if not exists ledger_business_day_idx on public.ledger_entries (business_id, sale_day) where sale_day is not null;
create index if not exists ledger_business_avail_idx on public.ledger_entries (business_id, available_at);
create index if not exists ledger_created_idx on public.ledger_entries (created_at desc, id desc);
create index if not exists ledger_order_idx on public.ledger_entries (order_id) where order_id is not null;

drop trigger if exists ledger_entries_insert_only on public.ledger_entries;
create trigger ledger_entries_insert_only before update or delete on public.ledger_entries for each row execute function public.forbid_update_delete();

-- wallets: one row per business, the running total of its ledger (pending included). Kept by a trigger, so it cannot drift.
create table if not exists public.wallets (
  business_id  uuid primary key references public.businesses (id) on delete cascade,
  balance_kobo bigint not null default 0,
  updated_at   timestamptz not null default now()
);

create or replace function public.ledger_apply_to_wallet()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.business_id is not null then
    insert into public.wallets (business_id, balance_kobo) values (new.business_id, new.amount_kobo)
    on conflict (business_id) do update set balance_kobo = public.wallets.balance_kobo + excluded.balance_kobo, updated_at = now();
  end if;
  return new;
end;
$$;

drop trigger if exists ledger_entries_wallet on public.ledger_entries;
create trigger ledger_entries_wallet after insert on public.ledger_entries for each row execute function public.ledger_apply_to_wallet();

alter table public.ledger_entries enable row level security;
alter table public.wallets enable row level security;

drop policy if exists ledger_select_owner on public.ledger_entries;
create policy ledger_select_owner on public.ledger_entries for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists ledger_select_admin on public.ledger_entries;
create policy ledger_select_admin on public.ledger_entries for select to authenticated using (public.is_admin());
drop policy if exists wallets_select_owner on public.wallets;
create policy wallets_select_owner on public.wallets for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists wallets_select_admin on public.wallets;
create policy wallets_select_admin on public.wallets for select to authenticated using (public.is_admin());

-- The hold period at this moment (platform_settings), falling back to the registry default.
create or replace function public.hold_period_days()
returns integer
language sql
stable
set search_path = ''
as $$
  select coalesce((select (value #>> '{}')::integer from public.platform_settings where key = 'hold_period_days'), 3)
$$;

-- ---------------------------------------------------------------------------------------------------
-- post_order_sale(order): the sale and its platform fee. Does nothing for an order that is not paid. Safe to repeat.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.post_order_sale(p_order_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  o record;
  v_day date;
  v_avail timestamptz;
begin
  select id, business_id, total_kobo, platform_fee_kobo, paid_at, order_number into o from public.orders where id = p_order_id;
  if not found or o.paid_at is null then return false; end if;
  v_day := (o.paid_at at time zone 'Africa/Lagos')::date;
  v_avail := o.paid_at + make_interval(days => public.hold_period_days());

  insert into public.ledger_entries (business_id, kind, amount_kobo, order_id, sale_day, available_at, note)
  values (o.business_id, 'sale', o.total_kobo, o.id, v_day, v_avail, 'Sale ' || o.order_number)
  on conflict do nothing;
  if o.platform_fee_kobo > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, order_id, sale_day, available_at, note)
    values (o.business_id, 'platform_fee', -o.platform_fee_kobo, o.id, v_day, v_avail, 'Platform fee ' || o.order_number)
    on conflict do nothing;
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- post_order_refund(refund): call once the refund is finalized (status 'refunded').
-- Orders that never had a sale entry (cancelled for stock after payment) post nothing: there is nothing to reverse.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.post_order_refund(p_refund_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  r record;
  o record;
  s record;
  v_after bigint;
  v_before bigint;
  v_fee_rev bigint;
  v_avail timestamptz;
begin
  select id, order_id, amount_kobo, refunded_at, status into r from public.refund_requests where id = p_refund_id;
  if not found or r.status <> 'refunded' then return false; end if;
  select id, business_id, total_kobo, platform_fee_kobo, order_number into o from public.orders where id = r.order_id;
  select sale_day, available_at into s from public.ledger_entries where order_id = o.id and kind = 'sale';
  if not found then return false; end if;

  -- cumulative refunded up to and including this one, in the order refunds finished
  select coalesce(sum(x.amount_kobo), 0) into v_after from public.refund_requests x
   where x.order_id = o.id and x.status = 'refunded' and (x.refunded_at, x.id) <= (r.refunded_at, r.id);
  v_before := v_after - r.amount_kobo;
  v_avail := case when s.available_at > now() then s.available_at else now() end;

  insert into public.ledger_entries (business_id, kind, amount_kobo, order_id, refund_id, sale_day, available_at, note)
  values (o.business_id, 'refund', -r.amount_kobo, o.id, r.id, s.sale_day, v_avail, 'Refund ' || o.order_number)
  on conflict do nothing;

  -- the platform fee on the refunded share, cumulative so the pieces add up to exactly the fee when everything is refunded
  v_fee_rev := (o.platform_fee_kobo * v_after) / o.total_kobo - (o.platform_fee_kobo * v_before) / o.total_kobo;
  if v_fee_rev > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, order_id, refund_id, sale_day, available_at, note)
    values (o.business_id, 'refund_fee_reversal', v_fee_rev, o.id, r.id, s.sale_day, v_avail, 'Fee returned on refund ' || o.order_number)
    on conflict do nothing;
  end if;
  return true;
end;
$$;

-- The publishing fee is platform revenue (Stage 4 left this entry for Stage 6).
create or replace function public.post_upload_fee(p_payment_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  p record;
begin
  select id, amount_kobo, purpose, status, paid_at into p from public.payments where id = p_payment_id;
  if not found or p.purpose <> 'upload_fee' or p.status <> 'paid' then return false; end if;
  insert into public.ledger_entries (business_id, kind, amount_kobo, payment_id, available_at, note)
  values (null, 'upload_fee', p.amount_kobo, p.id, coalesce(p.paid_at, now()), 'Publishing fee')
  on conflict do nothing;
  return true;
end;
$$;

revoke all on function public.post_order_sale(uuid) from public, anon, authenticated;
revoke all on function public.post_order_refund(uuid) from public, anon, authenticated;
revoke all on function public.post_upload_fee(uuid) from public, anon, authenticated;
