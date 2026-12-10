-- 033_escrow_functions.sql
-- Stage 8: every money or state change of an escrow is one locked function, called from the backend. Idempotent.
--
-- The rule that keeps the books honest: money held in escrow is NOT in the seller's ledger. It enters the ledger only when it is
-- released, as an ordinary `sale` plus `platform_fee` pair (so the wallet, the calendar, fees, the hold period and payouts all work
-- unchanged). A full refund therefore never touches the ledger at all. A partial refund posts only the share the seller keeps.
--   sale          + what the seller keeps (the whole total, or total minus the partial refund)
--   platform_fee  - the platform fee on that share, in integer kobo (cumulative-safe: floor(fee * kept / total))
-- Both carry sale_day (the Africa/Lagos day of the RELEASE) and available_at = release time + the hold period (PRD 5.9: "per the hold rule").
-- Each function locks the escrow row first and re-checks its status, so a double click, a webhook and a job can never act twice.

-- ---------------------------------------------------------------------------------------------------
-- ledger: entries can now belong to an escrow instead of an order
-- ---------------------------------------------------------------------------------------------------
alter table public.ledger_entries add column if not exists escrow_id uuid references public.escrows (id) on delete restrict;

alter table public.ledger_entries drop constraint if exists ledger_sale_day_chk;
alter table public.ledger_entries add constraint ledger_sale_day_chk check (
  kind not in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal')
  or (sale_day is not null and (order_id is not null or escrow_id is not null))
);

create unique index if not exists ledger_escrow_kind_uidx on public.ledger_entries (escrow_id, kind) where escrow_id is not null;
create index if not exists ledger_escrow_idx on public.ledger_entries (escrow_id) where escrow_id is not null;

-- ---------------------------------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------------------------------
create or replace function public.naira_text(p_kobo bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select '₦' || regexp_replace(to_char(p_kobo / 100.0, 'FM999,999,999,999,990.00'), '\.00$', '')
$$;

create or replace function public.escrow_log(p_escrow_id uuid, p_kind text, p_message text, p_actor uuid, p_role text)
returns void
language sql
set search_path = ''
as $$
  insert into public.escrow_events (escrow_id, kind, message, actor_id, actor_role) values (p_escrow_id, p_kind, left(p_message, 300), p_actor, p_role)
$$;

-- ---------------------------------------------------------------------------------------------------
-- fund_escrow(escrow): the payment landed. Moves pending_payment to held and starts the auto-release clock.
-- Returns: funded | already (nothing to do, safe repeat) | listing_taken (someone else's money is already in escrow for this
-- lodge, the caller must refund this buyer in full) | missing.
-- A payment that arrives after our checkout timed out is honoured unless the lodge was taken meanwhile.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.fund_escrow(p_escrow_id uuid)
returns text
language plpgsql
set search_path = ''
as $$
declare
  e record;
  v_paid timestamptz;
begin
  select * into e from public.escrows where id = p_escrow_id for update;
  if not found then return 'missing'; end if;
  if e.status in ('held', 'disputed', 'released', 'refunded') then return 'already'; end if;
  if e.status = 'cancelled' and e.cancel_reason = 'listing_taken_after_payment' then return 'listing_taken'; end if;

  if e.listing_id is not null then
    perform 1 from public.lodge_listings where id = e.listing_id for update;      -- serialises buyers of the same lodge
    if exists (select 1 from public.escrows x where x.listing_id = e.listing_id and x.id <> e.id and x.status in ('held', 'disputed', 'released')) then
      update public.escrows set status = 'cancelled', cancel_reason = 'listing_taken_after_payment', cancelled_at = now() where id = e.id;
      perform public.escrow_log(e.id, 'listing_taken', 'Another buyer secured this lodge first. Your payment is being refunded in full', null, 'system');
      return 'listing_taken';
    end if;
  end if;

  select paid_at into v_paid from public.payments where id = e.payment_id;
  v_paid := coalesce(v_paid, now());

  update public.escrows
     set status = 'held', paid_at = v_paid, release_at = v_paid + make_interval(days => e.release_days), cancelled_at = null, cancel_reason = null
   where id = e.id;
  perform public.escrow_log(e.id, 'paid', 'Payment received. ' || public.naira_text(e.total_kobo) || ' is held safely in escrow', null, 'system');

  update public.lodge_listings set status = 'rented' where id = e.listing_id and status in ('active', 'paused', 'expired');
  return 'funded';
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- post_escrow_release(escrow, kept): puts the seller's share into the ledger. Safe to repeat (unique index).
-- ---------------------------------------------------------------------------------------------------
create or replace function public.post_escrow_release(p_escrow_id uuid, p_kept_kobo bigint)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  e record;
  v_fee bigint;
  v_day date;
  v_avail timestamptz;
begin
  select id, business_id, escrow_number, total_kobo, platform_fee_kobo into e from public.escrows where id = p_escrow_id;
  if not found or p_kept_kobo <= 0 then return false; end if;
  v_fee := floor((e.platform_fee_kobo::numeric * p_kept_kobo) / e.total_kobo)::bigint;   -- numeric: fee x amount can pass the bigint range
  v_day := (now() at time zone 'Africa/Lagos')::date;
  v_avail := now() + make_interval(days => public.hold_period_days());

  insert into public.ledger_entries (business_id, kind, amount_kobo, escrow_id, sale_day, available_at, note)
  values (e.business_id, 'sale', p_kept_kobo, e.id, v_day, v_avail, 'Lodge ' || e.escrow_number)
  on conflict do nothing;
  if v_fee > 0 then
    insert into public.ledger_entries (business_id, kind, amount_kobo, escrow_id, sale_day, available_at, note)
    values (e.business_id, 'platform_fee', -v_fee, e.id, v_day, v_avail, 'Platform fee ' || e.escrow_number)
    on conflict do nothing;
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- release_escrow(escrow, resolution, actor, role, note): the whole amount goes to the seller.
--   buyer_confirmed  from held        the buyer tapped "Confirm I got value"
--   auto_release     from held        the release window is over (does nothing before release_at)
--   admin_release    from disputed    the admin decided for the seller
-- Returns released | noop (already settled, wrong state, or too early) | not_found.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.release_escrow(p_escrow_id uuid, p_resolution text, p_actor uuid, p_actor_role text, p_note text default null)
returns text
language plpgsql
set search_path = ''
as $$
declare
  e record;
  v_msg text;
begin
  if p_resolution not in ('buyer_confirmed', 'auto_release', 'admin_release') then raise exception 'bad resolution'; end if;
  select * into e from public.escrows where id = p_escrow_id for update;
  if not found then return 'not_found'; end if;

  if p_resolution = 'admin_release' then
    if e.status <> 'disputed' then return 'noop'; end if;
  else
    if e.status <> 'held' then return 'noop'; end if;
    if p_resolution = 'auto_release' and (e.release_at is null or e.release_at > now()) then return 'noop'; end if;
  end if;

  update public.escrows
     set status = 'released', resolution = p_resolution, released_kobo = e.total_kobo, refunded_kobo = 0,
         confirmed_at = case when p_resolution = 'buyer_confirmed' then now() else confirmed_at end,
         released_at = now(), resolved_at = now()
   where id = e.id;
  perform public.post_escrow_release(e.id, e.total_kobo);

  update public.disputes
     set status = 'resolved', outcome = 'release', resolution_note = left(p_note, 1000), resolved_by = p_actor, resolved_at = now()
   where escrow_id = e.id and status = 'open';

  v_msg := case p_resolution
    when 'buyer_confirmed' then 'The buyer confirmed they got value. ' || public.naira_text(e.total_kobo) || ' was released to the agent'
    when 'auto_release' then 'The release window ended with no dispute. ' || public.naira_text(e.total_kobo) || ' was released to the agent'
    else 'Quvex reviewed the dispute and released ' || public.naira_text(e.total_kobo) || ' to the agent' end;
  perform public.escrow_log(e.id, 'released', v_msg, p_actor, p_actor_role);
  return 'released';
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- open_escrow_dispute: freezes a held escrow. The reason (and any photos) become the first message of the thread.
-- Raises not_found, not_open (the money is not held any more: released, refunded, already disputed or not paid).
-- ---------------------------------------------------------------------------------------------------
create or replace function public.open_escrow_dispute(p_escrow_id uuid, p_actor uuid, p_role text, p_reason text, p_photos text[])
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  e record;
  v_id uuid;
begin
  if p_role not in ('buyer', 'seller') then raise exception 'bad role'; end if;
  select id, status into e from public.escrows where id = p_escrow_id for update;
  if not found then raise exception 'not_found'; end if;
  if e.status <> 'held' then raise exception 'not_open'; end if;

  insert into public.disputes (escrow_id, opened_by, opened_by_role, reason) values (e.id, p_actor, p_role, btrim(p_reason)) returning id into v_id;
  insert into public.dispute_messages (dispute_id, author_id, author_role, body, photos) values (v_id, p_actor, p_role, btrim(p_reason), coalesce(p_photos, '{}'));
  update public.escrows set status = 'disputed', disputed_at = now() where id = e.id;
  perform public.escrow_log(e.id, 'dispute_opened', 'The ' || case p_role when 'buyer' then 'buyer' else 'agent' end || ' opened a dispute. The money is frozen until Quvex decides', p_actor, p_role);
  return v_id;
end;
$$;

-- The person who opened a dispute can take it back while it is open. The escrow is held again and the auto-release clock
-- always has at least one more day on it, so the other side is not caught out by a release the moment it is withdrawn.
create or replace function public.withdraw_escrow_dispute(p_escrow_id uuid, p_actor uuid, p_role text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  e record;
  d record;
begin
  select id, status, release_at into e from public.escrows where id = p_escrow_id for update;
  if not found then return 'not_found'; end if;
  if e.status <> 'disputed' then return 'noop'; end if;
  select id, opened_by_role into d from public.disputes where escrow_id = e.id and status = 'open' for update;
  if not found then return 'noop'; end if;
  if d.opened_by_role <> p_role then return 'not_opener'; end if;

  update public.disputes set status = 'withdrawn' where id = d.id;
  update public.escrows set status = 'held', disputed_at = null, release_at = greatest(coalesce(e.release_at, now()), now() + interval '1 day') where id = e.id;
  perform public.escrow_log(e.id, 'dispute_withdrawn', 'The dispute was withdrawn. The money is held again', p_actor, p_role);
  return 'withdrawn';
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- resolve_escrow_dispute: the admin decides. outcome release | partial_refund | refund.
-- The decision is recorded in full here (status, split, ledger for the seller's share); the Paystack refund for the buyer's share is
-- then sent by the backend and tracked through refund_status (pending, processing, done, failed), so a Paystack outage can never leave
-- the books half done. Raises bad_refund_amount for a partial amount that is not strictly between 0 and the total.
-- Returns { result: resolved | released | noop | not_found, refundKobo }.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.resolve_escrow_dispute(p_escrow_id uuid, p_outcome text, p_refund_kobo bigint, p_admin uuid, p_note text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  e record;
  v_refund bigint;
  v_keep bigint;
  v_result text;
begin
  if p_outcome not in ('release', 'partial_refund', 'refund') then raise exception 'bad outcome'; end if;

  if p_outcome = 'release' then
    v_result := public.release_escrow(p_escrow_id, 'admin_release', p_admin, 'admin', p_note);
    return jsonb_build_object('result', v_result, 'refundKobo', 0);
  end if;

  select * into e from public.escrows where id = p_escrow_id for update;
  if not found then return jsonb_build_object('result', 'not_found', 'refundKobo', 0); end if;
  if e.status <> 'disputed' then return jsonb_build_object('result', 'noop', 'refundKobo', 0); end if;

  if p_outcome = 'refund' then
    v_refund := e.total_kobo;
  else
    if p_refund_kobo is null or p_refund_kobo <= 0 or p_refund_kobo >= e.total_kobo then raise exception 'bad_refund_amount'; end if;
    v_refund := p_refund_kobo;
  end if;
  v_keep := e.total_kobo - v_refund;

  update public.escrows
     set status = case when v_keep > 0 then 'released' else 'refunded' end,
         resolution = case when v_keep > 0 then 'admin_partial_refund' else 'admin_refund' end,
         released_kobo = v_keep, refunded_kobo = v_refund, refund_status = 'pending',
         released_at = case when v_keep > 0 then now() else null end, resolved_at = now()
   where id = e.id;
  if v_keep > 0 then perform public.post_escrow_release(e.id, v_keep); end if;

  update public.disputes
     set status = 'resolved', outcome = p_outcome, refund_kobo = v_refund, resolution_note = left(p_note, 1000), resolved_by = p_admin, resolved_at = now()
   where escrow_id = e.id and status = 'open';

  -- a full refund frees the lodge for the next student
  if v_keep = 0 then update public.lodge_listings set status = 'active' where id = e.listing_id and status = 'rented'; end if;

  perform public.escrow_log(e.id, 'dispute_resolved',
    case when v_keep > 0 then 'Quvex refunded ' || public.naira_text(v_refund) || ' to the buyer and released ' || public.naira_text(v_keep) || ' to the agent'
         else 'Quvex refunded the full ' || public.naira_text(v_refund) || ' to the buyer' end, p_admin, 'admin');
  return jsonb_build_object('result', 'resolved', 'refundKobo', v_refund);
end;
$$;

-- The Paystack refund finished: remember it on the payment too (once).
create or replace function public.finish_escrow_refund(p_escrow_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  e record;
begin
  select id, payment_id, refunded_kobo, refund_status into e from public.escrows where id = p_escrow_id for update;
  if not found or e.refund_status not in ('pending', 'processing', 'failed') or e.refunded_kobo <= 0 then return false; end if;
  update public.escrows set refund_status = 'done', refund_failure = null where id = e.id;
  update public.payments set refunded_kobo = refunded_kobo + e.refunded_kobo where id = e.payment_id;
  perform public.escrow_log(e.id, 'refund_sent', public.naira_text(e.refunded_kobo) || ' was returned to the buyer through Paystack', null, 'system');
  return true;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- listings: live lodges past their date become `expired` (the agent renews them for free)
-- ---------------------------------------------------------------------------------------------------
create or replace function public.expire_lodge_listings()
returns integer
language sql
set search_path = ''
as $$
  with x as (
    update public.lodge_listings set status = 'expired'
     where status = 'active' and expires_at is not null and expires_at <= now()
    returning 1
  )
  select count(*)::integer from x
$$;

-- ---------------------------------------------------------------------------------------------------
-- wallet_day_totals: unchanged except that a lodge release counts as a sale in the day's order count.
-- (Same function as 027, with escrow_id read in the CTE.)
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
    select l.sale_day, l.kind, l.amount_kobo, l.available_at, coalesce(l.order_id, l.escrow_id) as sale_ref,
           exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active) as linked,
           (exists (select 1 from public.orders o where o.id = l.order_id and o.status = 'disputed')
            or exists (select 1 from public.refund_requests r where r.order_id = l.order_id and r.status in ('requested', 'escalated', 'processing', 'failed'))) as held
      from public.ledger_entries l
     where l.business_id = p_business_id and l.sale_day between p_from and p_to
       and l.kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal')
  )
  select e.sale_day,
         (count(distinct e.sale_ref) filter (where e.kind = 'sale'))::integer,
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

revoke all on function public.fund_escrow(uuid) from public, anon, authenticated;
revoke all on function public.post_escrow_release(uuid, bigint) from public, anon, authenticated;
revoke all on function public.release_escrow(uuid, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.open_escrow_dispute(uuid, uuid, text, text, text[]) from public, anon, authenticated;
revoke all on function public.withdraw_escrow_dispute(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.resolve_escrow_dispute(uuid, text, bigint, uuid, text) from public, anon, authenticated;
revoke all on function public.finish_escrow_refund(uuid) from public, anon, authenticated;
revoke all on function public.expire_lodge_listings() from public, anon, authenticated;
revoke all on function public.escrow_log(uuid, text, text, uuid, text) from public, anon, authenticated;
revoke all on function public.wallet_day_totals(uuid, date, date) from public, anon, authenticated;
