-- 004_businesses.sql
-- A seller is a user with a business profile. Idempotent.

do $$ begin
  create type public.business_status as enum ('pending', 'active', 'suspended', 'banned');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type public.business_kind as enum ('merchant', 'lodge_agent', 'student');
exception when duplicate_object then null;
end $$;

create table if not exists public.businesses (
  id               uuid primary key default gen_random_uuid(),
  owner_id         uuid not null unique references public.profiles (id) on delete cascade,
  store_name       text not null check (char_length(btrim(store_name)) between 2 and 60),
  username         extensions.citext not null unique
                     check (username ~ '^[a-z0-9_]{3,30}$'),
  kind             public.business_kind not null default 'merchant',
  status           public.business_status not null default 'pending',
  status_reason    text,
  suspended_until  timestamptz,
  block_publishing boolean not null default false,
  logo_url         text,
  banner_url       text,
  bio              text check (bio is null or char_length(bio) <= 500),
  contact_phone    text not null,
  contact_email    extensions.citext,
  whatsapp         text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists businesses_status_idx on public.businesses (status);

drop trigger if exists businesses_set_updated_at on public.businesses;
create trigger businesses_set_updated_at
  before update on public.businesses
  for each row execute function public.set_updated_at();

alter table public.businesses enable row level security;

-- Public storefronts: everything except banned businesses.
drop policy if exists businesses_select_public on public.businesses;
create policy businesses_select_public on public.businesses
  for select to anon, authenticated using (status <> 'banned');

-- Owners always see their own row (including banned, so the app can explain why).
drop policy if exists businesses_select_owner on public.businesses;
create policy businesses_select_owner on public.businesses
  for select to authenticated using (owner_id = auth.uid());

drop policy if exists businesses_select_admin on public.businesses;
create policy businesses_select_admin on public.businesses
  for select to authenticated using (public.is_admin());

-- No insert/update/delete policies: all writes go through the backend (service role bypasses RLS).
