-- 040_admin_team.sql
-- Teams: every admin is a row in admin_members, and what an admin may do is a set of scopes in admin_scopes.
-- * A super admin (made by `pnpm make-admin`) has every scope, always. Nothing is stored for it: the backend expands it.
-- * Everyone else has exactly the scopes listed for them. The list of valid scope names lives in the backend (modules/iam/scopes.ts),
--   so adding a scope never needs a migration.
-- * `active = false` keeps the account and its scopes but locks the admin area.
-- Idempotent.

create table if not exists public.admin_members (
  user_id    uuid primary key references public.profiles (id) on delete cascade,
  is_super   boolean not null default false,
  active     boolean not null default true,
  added_by   uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.admin_scopes (
  user_id    uuid not null references public.admin_members (user_id) on delete cascade,
  scope      text not null check (scope ~ '^[a-z_]+[.][a-z_]+$'),
  granted_by uuid references public.profiles (id) on delete set null,
  granted_at timestamptz not null default now(),
  primary key (user_id, scope)
);

drop trigger if exists admin_members_set_updated_at on public.admin_members;
create trigger admin_members_set_updated_at
  before update on public.admin_members
  for each row execute function public.set_updated_at();

-- Keep the member list in step with profiles.role, whoever changes the role (script, backend, or SQL).
create or replace function public.sync_admin_member()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.role = 'admin' and old.role is distinct from 'admin' then
    insert into public.admin_members (user_id) values (new.id) on conflict (user_id) do nothing;
  elsif old.role = 'admin' and new.role is distinct from 'admin' then
    delete from public.admin_members where user_id = new.id; -- scopes go with it
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_sync_admin_member on public.profiles;
create trigger profiles_sync_admin_member
  after update of role on public.profiles
  for each row execute function public.sync_admin_member();

-- Admins that existed before scopes were introduced were all made by the script: they stay super admins.
insert into public.admin_members (user_id, is_super)
select id, true from public.profiles where role = 'admin'
on conflict (user_id) do nothing;

-- Read-only for the signed-in person (their own row). Every write goes through the backend.
alter table public.admin_members enable row level security;
alter table public.admin_scopes enable row level security;

drop policy if exists admin_members_select_own on public.admin_members;
create policy admin_members_select_own on public.admin_members
  for select to authenticated using (user_id = auth.uid());

drop policy if exists admin_scopes_select_own on public.admin_scopes;
create policy admin_scopes_select_own on public.admin_scopes
  for select to authenticated using (user_id = auth.uid());
