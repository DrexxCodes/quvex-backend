-- 039_moderation.sql
-- Stage 10: store moderation, the report queue and the audit viewer (PRD section 3, 5.13, 5.15). Idempotent.
--
-- A store is pending, active, suspended or banned. The admin Businesses screen moves it between them (backend only, always audited).
--   suspended  the owner sees a banner, still receives orders and sees the dashboard, cannot withdraw (and cannot publish when block_publishing is on).
--              An optional end date lifts it by itself.
--   banned     storefront and products are hidden, the seller area is closed, the balance is held for review. Only an admin restores it.

alter table public.businesses add column if not exists status_changed_at timestamptz;
alter table public.businesses add column if not exists status_changed_by uuid;

-- Where a store goes when a suspension or ban ends: back to active, unless it never passed ID approval (it would skip KYC) while KYC is required.
create or replace function public.restore_status_for(p_business_id uuid)
returns public.business_status
language sql
stable
set search_path = ''
as $$
  select case
    when b.badge is not null then 'active'::public.business_status
    when coalesce((select (s.value #>> '{}')::boolean from public.platform_settings s where s.key = 'kyc_required_sellers'), true) = false then 'active'::public.business_status
    else 'pending'::public.business_status
  end
  from public.businesses b where b.id = p_business_id
$$;
revoke all on function public.restore_status_for(uuid) from public, anon, authenticated;

-- Suspensions with an end date lift themselves. Run every minute by the moderation sweep. Each one is audited (no actor: the system) and
-- the owner is told by the status trigger. Returns how many stores came back.
create or replace function public.lift_expired_suspensions()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  r record;
  v_to public.business_status;
  v_n integer := 0;
begin
  for r in
    select id, store_name, status_reason from public.businesses
     where status = 'suspended' and suspended_until is not null and suspended_until <= now()
     order by suspended_until for update skip locked
  loop
    v_to := public.restore_status_for(r.id);
    update public.businesses
       set status = v_to, status_reason = null, suspended_until = null, block_publishing = false, status_changed_at = now(), status_changed_by = null
     where id = r.id;
    insert into public.audit_logs (actor_id, actor_email, action, entity_type, entity_id, details)
    values (null, null, 'business.suspension_expired', 'business', r.id::text, jsonb_build_object('store', r.store_name, 'was', r.status_reason, 'to', v_to));
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;
revoke all on function public.lift_expired_suspensions() from public, anon, authenticated;

-- The admin store list: search by name, username or owner email, newest first, and filter by status.
create index if not exists businesses_created_idx on public.businesses (created_at desc, id desc);

-- Reports (created in 036) get what the full moderation queue needs.
alter table public.reports add column if not exists handled_note text check (handled_note is null or char_length(handled_note) <= 500);
create index if not exists reports_status_idx on public.reports (status, created_at desc, id desc);

-- The audit viewer filters by area (the part of the action before the first dot) and by who did it.
create index if not exists audit_logs_action_idx on public.audit_logs (action text_pattern_ops, created_at desc);
