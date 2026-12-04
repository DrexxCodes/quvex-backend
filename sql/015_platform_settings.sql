-- 015_platform_settings.sql
-- Stage 4: every platform rule an admin can change without a deploy. One row per setting, value stored as jsonb.
-- The backend owns the list of valid keys, types and limits (modules/settings/registry.ts) and validates every write.
-- Defaults are seeded here so SQL functions in later stages can read them; the backend also falls back to its own
-- defaults when a row is missing. tests/settings.db.test.ts keeps the two lists identical. Idempotent.

create table if not exists public.platform_settings (
  key        text primary key check (key ~ '^[a-z][a-z0-9_]{1,59}$'),
  value      jsonb not null,
  updated_by uuid,
  updated_at timestamptz not null default now()
);

drop trigger if exists platform_settings_set_updated_at on public.platform_settings;
create trigger platform_settings_set_updated_at
  before update on public.platform_settings
  for each row execute function public.set_updated_at();

alter table public.platform_settings enable row level security;

-- Admins can read (the backend is the only writer). Sellers and buyers read the few public keys through GET /settings/public.
drop policy if exists platform_settings_select_admin on public.platform_settings;
create policy platform_settings_select_admin on public.platform_settings
  for select to authenticated using (public.is_admin());

insert into public.platform_settings (key, value) values
  ('approval_required_products',   'false'::jsonb),
  ('approval_required_lodges',     'false'::jsonb),
  ('upload_payment_enabled',       'false'::jsonb),
  ('upload_payment_amount_kobo',   '50000'::jsonb),   -- NGN 500
  ('fee_percent_bps',              '500'::jsonb),     -- 5.00 %
  ('fee_flat_kobo',                '0'::jsonb),
  ('hold_period_days',             '3'::jsonb),
  ('min_withdrawal_kobo',          '100000'::jsonb),  -- NGN 1,000
  ('payout_fee_payer',             '"seller"'::jsonb),
  ('payout_approval',              '"manual"'::jsonb),
  ('pin_lockout_minutes',          '60'::jsonb),
  ('reservation_minutes',          '15'::jsonb),
  ('lodge_auto_release_days',      '7'::jsonb),
  ('listing_expiry_days',          '30'::jsonb)
on conflict (key) do nothing;
