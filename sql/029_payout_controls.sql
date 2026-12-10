-- 029_payout_controls.sql
-- Stage 6: payout freezes (PRD 5.8.4) and the payout fee table (PRD 5.8.3). Idempotent.
--  seller_day   one seller, one SALE day (the day the sales were made, Africa/Lagos)
--  global_day   every seller, one SALE day
--  payout_date  no withdrawals at all on a calendar date or range (the day the withdrawal is ATTEMPTED), e.g. 25 December
-- Funds stay in the seller's balance. A freeze is lifted, never deleted, so the history stays.

create table if not exists public.payout_freezes (
  id          uuid primary key default gen_random_uuid(),
  scope       text not null check (scope in ('seller_day', 'global_day', 'payout_date')),
  business_id uuid references public.businesses (id) on delete cascade,
  day         date,                    -- seller_day, global_day
  date_from   date,                    -- payout_date
  date_to     date,                    -- payout_date (inclusive)
  reason      text not null check (char_length(btrim(reason)) between 3 and 300),
  created_by  uuid,
  created_at  timestamptz not null default now(),
  lifted_at   timestamptz,
  lifted_by   uuid,
  lift_reason text check (lift_reason is null or char_length(lift_reason) <= 300),
  constraint payout_freezes_shape_chk check (
    (scope = 'seller_day'  and business_id is not null and day is not null and date_from is null and date_to is null)
    or (scope = 'global_day'  and business_id is null and day is not null and date_from is null and date_to is null)
    or (scope = 'payout_date' and business_id is null and day is null and date_from is not null and date_to is not null and date_to >= date_from)
  )
);
create index if not exists payout_freezes_active_idx on public.payout_freezes (scope, day, date_from) where lifted_at is null;
create index if not exists payout_freezes_business_idx on public.payout_freezes (business_id, day) where business_id is not null;

alter table public.payout_freezes enable row level security;
-- Sellers see the freezes that touch them (the reason is shown on the calendar); admins see everything. Writes: backend only.
drop policy if exists payout_freezes_select_owner on public.payout_freezes;
create policy payout_freezes_select_owner on public.payout_freezes for select to authenticated using (
  business_id is null or exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists payout_freezes_select_admin on public.payout_freezes;
create policy payout_freezes_select_admin on public.payout_freezes for select to authenticated using (public.is_admin());

-- The freeze that blocks a withdrawal of `p_day` (sale day) for this seller when attempted on `p_today`, if any. payout_date wins, then the seller's own.
create or replace function public.active_freeze(p_business_id uuid, p_day date, p_today date)
returns table (id uuid, scope text, reason text, date_from date, date_to date)
language sql
stable
set search_path = ''
as $$
  select f.id, f.scope, f.reason, f.date_from, f.date_to
    from public.payout_freezes f
   where f.lifted_at is null
     and ((f.scope = 'payout_date' and p_today between f.date_from and f.date_to)
       or (f.scope = 'seller_day' and f.business_id = p_business_id and f.day = p_day)
       or (f.scope = 'global_day' and f.day = p_day))
   order by case f.scope when 'payout_date' then 0 when 'seller_day' then 1 else 2 end, f.created_at desc
   limit 1
$$;
revoke all on function public.active_freeze(uuid, date, date) from public, anon, authenticated;

-- Transfer fee by withdrawal amount. Seeded with Paystack's current NGN transfer schedule:
--   up to N5,000: N10   N5,001 to N50,000: N25   above N50,000: N50   (amounts in kobo)
-- The admin edits the table; the backend checks it has no gaps or overlaps. One flat override replaces the table when set.
create table if not exists public.payout_fee_tiers (
  id        uuid primary key default gen_random_uuid(),
  min_kobo  bigint not null check (min_kobo >= 0) unique,
  max_kobo  bigint check (max_kobo is null or max_kobo >= min_kobo),   -- null = no upper limit
  fee_kobo  bigint not null check (fee_kobo >= 0)
);

insert into public.payout_fee_tiers (min_kobo, max_kobo, fee_kobo)
select * from (values (0::bigint, 500000::bigint, 1000::bigint), (500001, 5000000, 2500), (5000001, null, 5000)) v(a, b, c)
where not exists (select 1 from public.payout_fee_tiers);

create table if not exists public.payout_fee_config (
  id                 integer primary key default 1 check (id = 1),
  flat_override_kobo bigint check (flat_override_kobo is null or flat_override_kobo >= 0),
  updated_by         uuid,
  updated_at         timestamptz not null default now()
);
insert into public.payout_fee_config (id) values (1) on conflict do nothing;

alter table public.payout_fee_tiers enable row level security;
alter table public.payout_fee_config enable row level security;
drop policy if exists payout_fee_tiers_select on public.payout_fee_tiers;
create policy payout_fee_tiers_select on public.payout_fee_tiers for select to authenticated using (true);
drop policy if exists payout_fee_config_select on public.payout_fee_config;
create policy payout_fee_config_select on public.payout_fee_config for select to authenticated using (true);
