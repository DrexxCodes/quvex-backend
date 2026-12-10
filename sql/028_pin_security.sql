-- 028_pin_security.sql
-- Stage 6: transaction PIN, security questions and lockout (PRD 5.8.2). Idempotent.
-- Only the backend connection reads or writes these tables: RLS is on with no policies and every grant is revoked, so a PIN hash
-- never reaches the browser, not even an admin's. The PIN and the answers are stored as salted scrypt hashes (lib/hash.ts).
--  pin_attempts keeps ONE counter per seller and scope on the server, across all devices. scope 'pin' = wrong PINs at withdrawal,
--  'reset' = wrong security answers. 3 in a row set locked_until (pin_lockout_minutes from platform_settings); a correct entry clears it.

create table if not exists public.security_questions (
  id         uuid primary key default gen_random_uuid(),
  question   text not null unique check (char_length(btrim(question)) between 8 and 160),
  active     boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

insert into public.security_questions (question, sort_order) values
  ('What was the name of your first pet?', 10),
  ('What is your mother''s maiden name?', 20),
  ('What was the name of your primary school?', 30),
  ('In which town or city were you born?', 40),
  ('What was the make of your first phone?', 50),
  ('What is the name of your best childhood friend?', 60),
  ('What was your childhood nickname?', 70),
  ('What was the first thing you ever sold?', 80),
  ('What is your favourite food as a child?', 90),
  ('What street did you grow up on?', 100)
on conflict (question) do nothing;

create table if not exists public.transaction_pins (
  business_id uuid primary key references public.businesses (id) on delete cascade,
  pin_hash    text not null,
  pin_length  integer not null check (pin_length in (4, 6)),
  set_at      timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.user_security_answers (
  business_id uuid not null references public.businesses (id) on delete cascade,
  question_id uuid not null references public.security_questions (id) on delete restrict,
  answer_hash text not null,
  created_at  timestamptz not null default now(),
  primary key (business_id, question_id)
);

create table if not exists public.pin_attempts (
  business_id  uuid not null references public.businesses (id) on delete cascade,
  scope        text not null check (scope in ('pin', 'reset')),
  failures     integer not null default 0 check (failures >= 0),
  locked_until timestamptz,
  updated_at   timestamptz not null default now(),
  primary key (business_id, scope)
);

-- One-time links for "Forgot PIN" step two (the email link). Only a hash of the token is stored.
create table if not exists public.pin_reset_tokens (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  token_hash  text not null unique,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists pin_reset_tokens_business_idx on public.pin_reset_tokens (business_id, created_at desc);

drop trigger if exists transaction_pins_set_updated_at on public.transaction_pins;
create trigger transaction_pins_set_updated_at before update on public.transaction_pins for each row execute function public.set_updated_at();

alter table public.security_questions enable row level security;
alter table public.transaction_pins enable row level security;
alter table public.user_security_answers enable row level security;
alter table public.pin_attempts enable row level security;
alter table public.pin_reset_tokens enable row level security;

-- The question list is not secret: signed-in users may read the active ones.
drop policy if exists security_questions_select on public.security_questions;
create policy security_questions_select on public.security_questions for select to authenticated using (active or public.is_admin());
revoke all on public.transaction_pins, public.user_security_answers, public.pin_attempts, public.pin_reset_tokens from public, anon, authenticated;

-- Records one wrong try and locks at `p_max` in a row. Returns the state afterwards. One statement, so parallel guesses cannot skip the count.
create or replace function public.pin_record_failure(p_business_id uuid, p_scope text, p_max integer, p_lock_minutes integer)
returns table (failures integer, locked_until timestamptz)
language sql
set search_path = ''
as $$
  insert into public.pin_attempts as a (business_id, scope, failures, locked_until)
  values (p_business_id, p_scope, 1, case when 1 >= p_max then now() + make_interval(mins => p_lock_minutes) end)
  on conflict (business_id, scope) do update set
    failures = case when a.locked_until is not null and a.locked_until <= now() then 1 else a.failures + 1 end,
    locked_until = case
      when a.locked_until is not null and a.locked_until > now() then a.locked_until
      when (case when a.locked_until is not null and a.locked_until <= now() then 1 else a.failures + 1 end) >= p_max then now() + make_interval(mins => p_lock_minutes)
      else null end,
    updated_at = now()
  returning a.failures, a.locked_until
$$;
revoke all on function public.pin_record_failure(uuid, text, integer, integer) from public, anon, authenticated;
