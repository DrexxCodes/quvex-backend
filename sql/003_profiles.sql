-- 003_profiles.sql
-- One profile per Supabase auth user. Role lives here and is the source of truth for RBAC.
-- Idempotent.

do $$ begin
  create type public.user_role as enum ('user', 'seller', 'admin');
exception when duplicate_object then null;
end $$;

create table if not exists public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  email      extensions.citext not null,
  full_name  text,
  phone      text,
  role       public.user_role not null default 'user',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists profiles_role_idx on public.profiles (role);

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- Role helper for RLS. SECURITY DEFINER so policies on profiles can call it without recursing.
create or replace function public.app_role()
returns public.user_role
language sql
stable
security definer
set search_path = ''
as $$
  select role from public.profiles where id = auth.uid()
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select role = 'admin' from public.profiles where id = auth.uid()), false)
$$;

-- New auth user -> profile. The role is ALWAYS 'user'; user metadata is never trusted for it.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, full_name, phone)
  values (
    new.id,
    new.email,
    nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(btrim(new.raw_user_meta_data ->> 'phone'), '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Keep email in sync when the auth user changes it.
create or replace function public.handle_user_email_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.email is distinct from old.email then
    update public.profiles set email = new.email where id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_email_changed on auth.users;
create trigger on_auth_user_email_changed
  after update of email on auth.users
  for each row execute function public.handle_user_email_change();

-- Signed-in users can never change their own role (or id/email) through the API or Supabase client.
-- Only the service role / direct database connections (the backend) may change a role.
create or replace function public.protect_profile_columns()
returns trigger
language plpgsql
as $$
begin
  if coalesce(auth.role(), 'service_role') in ('authenticated', 'anon') then
    if new.role is distinct from old.role then
      raise exception 'role can only be changed by the backend' using errcode = 'insufficient_privilege';
    end if;
    if new.id is distinct from old.id or new.email is distinct from old.email then
      raise exception 'id and email cannot be edited here' using errcode = 'insufficient_privilege';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_protect_columns on public.profiles;
create trigger profiles_protect_columns
  before update on public.profiles
  for each row execute function public.protect_profile_columns();

alter table public.profiles enable row level security;

drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated using (id = auth.uid());

drop policy if exists profiles_select_admin on public.profiles;
create policy profiles_select_admin on public.profiles
  for select to authenticated using (public.is_admin());

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- No insert or delete policies: profiles are created by the trigger and removed by cascade.

-- Backfill any auth users that existed before this file ran.
insert into public.profiles (id, email, full_name, phone)
select u.id, u.email,
       nullif(btrim(u.raw_user_meta_data ->> 'full_name'), ''),
       nullif(btrim(u.raw_user_meta_data ->> 'phone'), '')
from auth.users u
on conflict (id) do nothing;
