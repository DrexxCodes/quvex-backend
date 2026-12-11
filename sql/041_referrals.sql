-- 041_referrals.sql
-- Referrals. One code per person (qvx- plus 6 lowercase letters or digits). A signup that carries a code is attached to it
-- (`referrals`, one row per referred person) and COUNTED once the email is confirmed (Google sign-ins are confirmed on the spot).
-- Counting updates three things in one transaction:
--   referral_stats  the all-time total of each referrer
--   referral_daily  signups per referrer per Africa/Lagos day (the last-7-days graph reads this)
--   referral_codes.uses  the same total per code, so the admin list needs no counting
-- Idempotent.

create table if not exists public.referral_codes (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null unique references public.profiles (id) on delete cascade,
  code       text not null unique check (code ~ '^qvx-[a-z0-9]{6}$'),
  uses       integer not null default 0 check (uses >= 0),
  created_at timestamptz not null default now()
);
create index if not exists referral_codes_recent_idx on public.referral_codes (created_at desc, id desc);

create table if not exists public.referrals (
  id          uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references public.profiles (id) on delete cascade,
  referred_id uuid not null unique references public.profiles (id) on delete cascade,
  code_id     uuid not null references public.referral_codes (id) on delete cascade,
  counted_at  timestamptz,
  created_at  timestamptz not null default now(),
  check (referrer_id <> referred_id)
);
create index if not exists referrals_code_idx on public.referrals (code_id, created_at desc, id desc);
create index if not exists referrals_referrer_idx on public.referrals (referrer_id);

-- All-time total per person. Not derived from `referrals`: it survives a referred account being deleted.
create table if not exists public.referral_stats (
  user_id         uuid primary key references public.profiles (id) on delete cascade,
  total_referrals integer not null default 0 check (total_referrals >= 0),
  updated_at      timestamptz not null default now()
);

create table if not exists public.referral_daily (
  referrer_id uuid not null references public.profiles (id) on delete cascade,
  day         date not null,
  signups     integer not null default 0 check (signups >= 0),
  primary key (referrer_id, day)
);

-- Attach a signup to a code. False when the code does not exist, is the person's own, or they already have a referrer.
create or replace function public.referral_attach(p_referred uuid, p_code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code public.referral_codes;
  v_rows integer;
begin
  select * into v_code from public.referral_codes where code = lower(btrim(p_code));
  if not found or v_code.user_id = p_referred then
    return false;
  end if;
  insert into public.referrals (referrer_id, referred_id, code_id)
  values (v_code.user_id, p_referred, v_code.id)
  on conflict (referred_id) do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

-- Count an attached signup, once. The conditional update is the lock: two callers cannot both count the same person.
create or replace function public.referral_count(p_referred uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.referrals;
  v_day date := (now() at time zone 'Africa/Lagos')::date;
begin
  update public.referrals set counted_at = now()
   where referred_id = p_referred and counted_at is null
  returning * into r;
  if not found then
    return false;
  end if;
  insert into public.referral_stats (user_id, total_referrals) values (r.referrer_id, 1)
  on conflict (user_id) do update set total_referrals = public.referral_stats.total_referrals + 1, updated_at = now();
  insert into public.referral_daily (referrer_id, day, signups) values (r.referrer_id, v_day, 1)
  on conflict (referrer_id, day) do update set signups = public.referral_daily.signups + 1;
  update public.referral_codes set uses = uses + 1 where id = r.code_id;
  return true;
end;
$$;

-- Late claim for sign-ins that cannot carry the code in their metadata (Google). Only for a brand-new account with no referrer.
-- Returns ok | invalid | self | already | too_late.
create or replace function public.referral_claim(p_user uuid, p_code text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_created timestamptz;
  v_confirmed timestamptz;
  v_owner uuid;
begin
  if exists (select 1 from public.referrals where referred_id = p_user) then
    return 'already';
  end if;
  select p.created_at, u.email_confirmed_at into v_created, v_confirmed
    from public.profiles p join auth.users u on u.id = p.id where p.id = p_user;
  if v_created is null or v_created < now() - interval '1 day' then
    return 'too_late';
  end if;
  select user_id into v_owner from public.referral_codes where code = lower(btrim(p_code));
  if v_owner is null then return 'invalid'; end if;
  if v_owner = p_user then return 'self'; end if;
  if not public.referral_attach(p_user, p_code) then return 'already'; end if;
  if v_confirmed is not null then perform public.referral_count(p_user); end if;
  return 'ok';
end;
$$;

-- A new profile whose signup metadata carries `ref` is attached (and counted if already confirmed).
-- A bad code or any error here must never block the signup, hence the exception block.
create or replace function public.handle_profile_referral()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref text;
  v_confirmed timestamptz;
begin
  select nullif(btrim(raw_user_meta_data ->> 'ref'), ''), email_confirmed_at into v_ref, v_confirmed
    from auth.users where id = new.id;
  if v_ref is null then
    return new;
  end if;
  begin
    if public.referral_attach(new.id, v_ref) and v_confirmed is not null then
      perform public.referral_count(new.id);
    end if;
  exception when others then
    null;
  end;
  return new;
end;
$$;

drop trigger if exists profiles_referral on public.profiles;
create trigger profiles_referral
  after insert on public.profiles
  for each row execute function public.handle_profile_referral();

-- Email confirmed later: that is the moment a referral counts.
create or replace function public.handle_user_confirmed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null then
    begin
      perform public.referral_count(new.id);
    exception when others then
      null;
    end;
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_confirmed on auth.users;
create trigger on_auth_user_confirmed
  after update of email_confirmed_at on auth.users
  for each row execute function public.handle_user_confirmed();

-- Read-only for the owner. Writes go through the backend and the functions above.
alter table public.referral_codes enable row level security;
alter table public.referrals enable row level security;
alter table public.referral_stats enable row level security;
alter table public.referral_daily enable row level security;

drop policy if exists referral_codes_select_own on public.referral_codes;
create policy referral_codes_select_own on public.referral_codes for select to authenticated using (user_id = auth.uid());
drop policy if exists referral_codes_select_admin on public.referral_codes;
create policy referral_codes_select_admin on public.referral_codes for select to authenticated using (public.is_admin());
drop policy if exists referrals_select_own on public.referrals;
create policy referrals_select_own on public.referrals for select to authenticated using (referrer_id = auth.uid());
drop policy if exists referral_stats_select_own on public.referral_stats;
create policy referral_stats_select_own on public.referral_stats for select to authenticated using (user_id = auth.uid());
drop policy if exists referral_daily_select_own on public.referral_daily;
create policy referral_daily_select_own on public.referral_daily for select to authenticated using (referrer_id = auth.uid());
