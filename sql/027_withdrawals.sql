-- 027_withdrawals.sql
-- Stage 6: bank accounts, day-based withdrawals and the payout functions (PRD 5.8, 5.8.1, 5.8.3). Idempotent.
--
-- A withdrawal takes ONE sale day (Africa/Lagos): everything of that day that has cleared the hold, is not held by an open refund or
-- dispute and is not already part of another withdrawal. The entries are linked in withdrawal_items; a unique index allows an entry
-- in only ONE active withdrawal, so a day cannot be paid twice (double tap, retry, two tabs). Creating a withdrawal locks the seller's
-- wallet row first, so two requests for the same seller queue up.
-- Ledger effect: payout (-(amount - seller fee)), payout_fee (-fee, only when the seller bears it) or payout_fee_cost (platform, -fee,
-- when the platform bears it). If the transfer fails or reverses, reverse_withdrawal posts the opposite entries and releases the links:
-- the day is Withdrawable again.
-- Statuses: pending_approval (manual approval), processing (transfer started), success, failed, reversed, rejected (admin said no).

create table if not exists public.bank_accounts (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  bank_code      text not null check (bank_code ~ '^[0-9A-Za-z]{2,12}$'),
  bank_name      text not null check (char_length(bank_name) between 2 and 120),
  account_number text not null check (account_number ~ '^[0-9]{10}$'),
  account_name   text not null check (char_length(account_name) between 1 and 200),
  recipient_code text,                                  -- Paystack transfer recipient, created on first use
  created_at     timestamptz not null default now(),
  unique (business_id, bank_code, account_number)
);
create index if not exists bank_accounts_business_idx on public.bank_accounts (business_id, created_at desc);

-- The Paystack bank list, kept 24 hours so the browser never calls Paystack (one row).
create table if not exists public.bank_list_cache (
  id         integer primary key default 1 check (id = 1),
  banks      jsonb not null,
  fetched_at timestamptz not null default now()
);

create table if not exists public.withdrawals (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete restrict,
  sale_day        date not null,
  amount_kobo     bigint not null check (amount_kobo > 0),            -- the day's withdrawable net
  fee_kobo        bigint not null default 0 check (fee_kobo >= 0),    -- payout (transfer) fee, snapshotted
  fee_payer       text not null check (fee_payer in ('platform', 'seller')),
  payout_kobo     bigint not null check (payout_kobo > 0),            -- what lands in the bank
  status          text not null default 'processing'
                    check (status in ('pending_approval', 'processing', 'success', 'failed', 'reversed', 'rejected')),
  bank_code       text not null,
  bank_name       text not null,
  account_number  text not null check (account_number ~ '^[0-9]{10}$'),
  account_name    text not null,
  recipient_code  text,
  reference       text not null unique check (reference ~ '^[a-z0-9_-]{16,50}$'),   -- our transfer reference
  transfer_code   text,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 100),
  failure_reason  text,
  requested_by    uuid,
  decided_by      uuid,
  decided_at      timestamptz,
  completed_at    timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (business_id, idempotency_key),
  constraint withdrawals_payout_chk check (payout_kobo = amount_kobo - case when fee_payer = 'seller' then fee_kobo else 0 end)
);
create index if not exists withdrawals_business_idx on public.withdrawals (business_id, created_at desc, id desc);
create index if not exists withdrawals_day_idx on public.withdrawals (business_id, sale_day);
create index if not exists withdrawals_status_idx on public.withdrawals (status, created_at) where status in ('pending_approval', 'processing');

drop trigger if exists withdrawals_set_updated_at on public.withdrawals;
create trigger withdrawals_set_updated_at before update on public.withdrawals for each row execute function public.set_updated_at();

-- Link between a withdrawal and the ledger entries it pays. `active` goes false when the withdrawal fails or reverses.
create table if not exists public.withdrawal_items (
  id              uuid primary key default gen_random_uuid(),
  withdrawal_id   uuid not null references public.withdrawals (id) on delete cascade,
  ledger_entry_id uuid not null references public.ledger_entries (id) on delete restrict,
  active          boolean not null default true,
  created_at      timestamptz not null default now()
);
create unique index if not exists withdrawal_items_one_active_uidx on public.withdrawal_items (ledger_entry_id) where active;
create index if not exists withdrawal_items_withdrawal_idx on public.withdrawal_items (withdrawal_id);

do $$ begin
  alter table public.ledger_entries add constraint ledger_withdrawal_fk foreign key (withdrawal_id) references public.withdrawals (id) on delete restrict;
exception when duplicate_object then null;
end $$;

alter table public.bank_accounts enable row level security;
alter table public.bank_list_cache enable row level security;
alter table public.withdrawals enable row level security;
alter table public.withdrawal_items enable row level security;
revoke all on public.bank_list_cache from public, anon, authenticated;

drop policy if exists bank_accounts_select_owner on public.bank_accounts;
create policy bank_accounts_select_owner on public.bank_accounts for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists withdrawals_select_owner on public.withdrawals;
create policy withdrawals_select_owner on public.withdrawals for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists withdrawals_select_admin on public.withdrawals;
create policy withdrawals_select_admin on public.withdrawals for select to authenticated using (public.is_admin());
drop policy if exists withdrawal_items_select_admin on public.withdrawal_items;
create policy withdrawal_items_select_admin on public.withdrawal_items for select to authenticated using (public.is_admin());
-- Account numbers are the seller's own data: no admin policy on bank_accounts, the admin sees them on the withdrawal row.

-- ---------------------------------------------------------------------------------------------------
-- wallet_day_totals(business, from, to): one row per sale day that has entries. The calendar reads this: ONE query per month.
-- Only sale-side entries (sale, platform_fee, refund, refund_fee_reversal) belong to a day. Linked = part of an active withdrawal.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.wallet_day_totals(p_business_id uuid, p_from date, p_to date)
returns table (
  day date, orders integer, gross_kobo bigint, fees_kobo bigint, refunds_kobo bigint, net_kobo bigint,
  withdrawable_kobo bigint, pending_kobo bigint, held_kobo bigint, withdrawn_kobo bigint, unlocks_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  with e as (
    select l.sale_day, l.kind, l.amount_kobo, l.available_at, l.order_id,
           exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active) as linked,
           (exists (select 1 from public.orders o where o.id = l.order_id and o.status = 'disputed')
            or exists (select 1 from public.refund_requests r where r.order_id = l.order_id and r.status in ('requested', 'escalated', 'processing', 'failed'))) as held
      from public.ledger_entries l
     where l.business_id = p_business_id and l.sale_day between p_from and p_to
       and l.kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal')
  )
  select e.sale_day,
         (count(distinct e.order_id) filter (where e.kind = 'sale'))::integer,
         coalesce(sum(e.amount_kobo) filter (where e.kind = 'sale'), 0)::bigint,
         coalesce(-sum(e.amount_kobo) filter (where e.kind in ('platform_fee', 'refund_fee_reversal')), 0)::bigint,
         coalesce(-sum(e.amount_kobo) filter (where e.kind = 'refund'), 0)::bigint,
         coalesce(sum(e.amount_kobo), 0)::bigint,
         coalesce(sum(e.amount_kobo) filter (where not e.linked and e.available_at <= now() and not e.held), 0)::bigint,
         coalesce(sum(e.amount_kobo) filter (where not e.linked and e.available_at > now()), 0)::bigint,
         coalesce(sum(e.amount_kobo) filter (where not e.linked and e.available_at <= now() and e.held), 0)::bigint,
         coalesce(sum(e.amount_kobo) filter (where e.linked), 0)::bigint,
         min(e.available_at) filter (where not e.linked and e.available_at > now())
    from e
   group by e.sale_day
   order by e.sale_day
$$;

-- Whole-wallet picture for the summary strip. available_ledger counts every released entry including payouts, so it is what the
-- seller really holds; it must never be negative when a withdrawal is created. `owed_kobo` is what the seller owes after a refund of withdrawn money.
create or replace function public.wallet_balances(p_business_id uuid)
returns table (withdrawable_kobo bigint, pending_kobo bigint, held_kobo bigint, withdrawn_kobo bigint, available_ledger_kobo bigint, balance_kobo bigint)
language sql
stable
set search_path = ''
as $$
  with e as (
    select l.kind, l.amount_kobo, l.available_at,
           exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active) as linked,
           (l.order_id is not null and (exists (select 1 from public.orders o where o.id = l.order_id and o.status = 'disputed')
            or exists (select 1 from public.refund_requests r where r.order_id = l.order_id and r.status in ('requested', 'escalated', 'processing', 'failed')))) as held
      from public.ledger_entries l where l.business_id = p_business_id
  )
  select
    coalesce(sum(amount_kobo) filter (where kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal') and not linked and available_at <= now() and not held), 0)::bigint,
    coalesce(sum(amount_kobo) filter (where kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal') and not linked and available_at > now()), 0)::bigint,
    coalesce(sum(amount_kobo) filter (where kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal') and not linked and available_at <= now() and held), 0)::bigint,
    coalesce(-sum(amount_kobo) filter (where kind in ('payout', 'payout_fee', 'payout_reversal')), 0)::bigint,
    coalesce(sum(amount_kobo) filter (where available_at <= now()), 0)::bigint,
    coalesce(sum(amount_kobo), 0)::bigint
    from e
$$;

-- ---------------------------------------------------------------------------------------------------
-- create_withdrawal: all or nothing, one seller at a time.
-- Raises (message = reason): nothing_to_withdraw, amount_changed (detail = the amount now), below_minimum, balance_negative, fee_too_high.
-- Returns { id, replay } : replay is true when this idempotency key already made a withdrawal (a double tap or retry).
-- ---------------------------------------------------------------------------------------------------
create or replace function public.create_withdrawal(
  p_business_id uuid, p_day date, p_expected_kobo bigint, p_idempotency_key text, p_min_kobo bigint,
  p_fee_kobo bigint, p_fee_payer text, p_bank_code text, p_bank_name text, p_account_number text, p_account_name text,
  p_recipient_code text, p_reference text, p_status text, p_requested_by uuid
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_existing uuid;
  v_amount bigint;
  v_avail bigint;
  v_payout bigint;
  v_id uuid;
begin
  insert into public.wallets (business_id) values (p_business_id) on conflict do nothing;
  perform 1 from public.wallets where business_id = p_business_id for update;      -- serialises this seller's withdrawals

  select id into v_existing from public.withdrawals where business_id = p_business_id and idempotency_key = p_idempotency_key;
  if found then return jsonb_build_object('id', v_existing, 'replay', true); end if;

  select coalesce(sum(l.amount_kobo), 0) into v_amount
    from public.ledger_entries l
   where l.business_id = p_business_id and l.sale_day = p_day
     and l.kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal')
     and l.available_at <= now()
     and not exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active)
     and not exists (select 1 from public.orders o where o.id = l.order_id and o.status = 'disputed')
     and not exists (select 1 from public.refund_requests r where r.order_id = l.order_id and r.status in ('requested', 'escalated', 'processing', 'failed'));

  if v_amount <= 0 then raise exception 'nothing_to_withdraw'; end if;
  if v_amount <> p_expected_kobo then raise exception 'amount_changed' using detail = v_amount::text; end if;
  if v_amount < p_min_kobo then raise exception 'below_minimum' using detail = p_min_kobo::text; end if;
  if p_fee_payer = 'seller' and p_fee_kobo >= v_amount then raise exception 'fee_too_high'; end if;

  -- what the seller really holds must still be >= 0 afterwards (a refund of money already paid out is recovered from new earnings first)
  select coalesce(sum(amount_kobo), 0) into v_avail from public.ledger_entries where business_id = p_business_id and available_at <= now();
  if v_avail - v_amount < 0 then raise exception 'balance_negative' using detail = v_avail::text; end if;

  v_payout := v_amount - case when p_fee_payer = 'seller' then p_fee_kobo else 0 end;
  insert into public.withdrawals (business_id, sale_day, amount_kobo, fee_kobo, fee_payer, payout_kobo, status, bank_code, bank_name, account_number,
                                  account_name, recipient_code, reference, idempotency_key, requested_by)
  values (p_business_id, p_day, v_amount, p_fee_kobo, p_fee_payer, v_payout, p_status, p_bank_code, p_bank_name, p_account_number,
          p_account_name, p_recipient_code, p_reference, p_idempotency_key, p_requested_by)
  returning id into v_id;

  insert into public.withdrawal_items (withdrawal_id, ledger_entry_id)
  select v_id, l.id
    from public.ledger_entries l
   where l.business_id = p_business_id and l.sale_day = p_day
     and l.kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal')
     and l.available_at <= now()
     and not exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active)
     and not exists (select 1 from public.orders o where o.id = l.order_id and o.status = 'disputed')
     and not exists (select 1 from public.refund_requests r where r.order_id = l.order_id and r.status in ('requested', 'escalated', 'processing', 'failed'));

  insert into public.ledger_entries (business_id, kind, amount_kobo, withdrawal_id, sale_day, available_at, note)
  values (p_business_id, 'payout', -v_payout, v_id, null, now(), 'Withdrawal for ' || p_day::text);
  if p_fee_payer = 'seller' and p_fee_kobo > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, withdrawal_id, available_at, note)
    values (p_business_id, 'payout_fee', -p_fee_kobo, v_id, now(), 'Payout fee');
  elsif p_fee_payer = 'platform' and p_fee_kobo > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, withdrawal_id, available_at, note)
    values (null, 'payout_fee_cost', -p_fee_kobo, v_id, now(), 'Payout fee paid by the platform');
  end if;
  return jsonb_build_object('id', v_id, 'replay', false);
end;
$$;

-- Undoes a withdrawal that did not pay out (or paid out and was sent back): opposite ledger entries, links released, day Withdrawable again.
-- Returns false when it was already reversed, failed or rejected (so a repeated webhook does nothing).
create or replace function public.reverse_withdrawal(p_id uuid, p_status text, p_reason text)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  w record;
  v_seller bigint;
  v_platform bigint;
begin
  if p_status not in ('failed', 'reversed', 'rejected') then raise exception 'bad status'; end if;
  select id, business_id, status, amount_kobo, fee_kobo, fee_payer, payout_kobo into w from public.withdrawals where id = p_id for update;
  if not found or w.status not in ('pending_approval', 'processing', 'success') then return false; end if;

  update public.withdrawals set status = p_status, failure_reason = left(p_reason, 300), completed_at = now() where id = p_id;
  update public.withdrawal_items set active = false where withdrawal_id = p_id and active;

  select coalesce(-sum(amount_kobo), 0) into v_seller from public.ledger_entries where withdrawal_id = p_id and business_id is not null and kind in ('payout', 'payout_fee');
  select coalesce(-sum(amount_kobo), 0) into v_platform from public.ledger_entries where withdrawal_id = p_id and business_id is null and kind = 'payout_fee_cost';
  if v_seller > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, withdrawal_id, available_at, note)
    values (w.business_id, 'payout_reversal', v_seller, p_id, now(), 'Withdrawal ' || p_status);
  end if;
  if v_platform > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, withdrawal_id, available_at, note)
    values (null, 'payout_fee_cost_reversal', v_platform, p_id, now(), 'Withdrawal ' || p_status);
  end if;
  return true;
end;
$$;

revoke all on function public.wallet_day_totals(uuid, date, date) from public, anon, authenticated;
revoke all on function public.wallet_balances(uuid) from public, anon, authenticated;
revoke all on function public.create_withdrawal(uuid, date, bigint, text, bigint, bigint, text, text, text, text, text, text, text, text, uuid) from public, anon, authenticated;
revoke all on function public.reverse_withdrawal(uuid, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------
-- Backfill: money that moved before the ledger existed (Stage 4 upload fees, Stage 5 paid orders and finished refunds). Safe to repeat.
-- ---------------------------------------------------------------------------------------------------
select public.post_order_sale(o.id) from public.orders o
 where o.paid_at is not null and o.status in ('paid', 'processing', 'shipped', 'delivered', 'completed', 'refunded', 'disputed');
select public.post_order_refund(r.id) from public.refund_requests r where r.status = 'refunded' order by r.refunded_at;
select public.post_upload_fee(p.id) from public.payments p where p.purpose = 'upload_fee' and p.status = 'paid';
