-- 044_user_accounts.sql
-- Admin "Users" page: switching an account off. Idempotent.
--  * profiles.disabled_at / disabled_reason   set by an admin through the backend. The API treats a disabled person as signed out on the very next request
--                                             (the backend also blocks the Supabase sign-in, so a new session cannot be made).
-- A signed-in person can never clear their own flag (same guard as role and badge).

alter table public.profiles add column if not exists disabled_at timestamptz;
alter table public.profiles add column if not exists disabled_reason text check (disabled_reason is null or char_length(disabled_reason) <= 300);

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
    if new.badge is distinct from old.badge or new.badge_at is distinct from old.badge_at then
      raise exception 'badges can only be changed by the backend' using errcode = 'insufficient_privilege';
    end if;
    if new.disabled_at is distinct from old.disabled_at or new.disabled_reason is distinct from old.disabled_reason then
      raise exception 'account status can only be changed by the backend' using errcode = 'insufficient_privilege';
    end if;
  end if;
  return new;
end;
$$;
