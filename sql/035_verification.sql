-- 035_verification.sql
-- Stage 9: KYC, badges and NDPR document handling (PRD 5.16). Idempotent.
--
-- A person (buyer or seller) submits an ID photo, a LIVE selfie holding it, and for businesses a shop address or CAC / office details.
-- The photos go to a PRIVATE bucket (nobody can read them from a browser, admins see them through short-lived signed links made by the
-- backend). An admin approves or rejects with a reason. Approval puts a badge on the person (and their store) and, for a seller whose store
-- was waiting for KYC, switches the store from `pending` to `active`, which is what lets them publish.
-- NDPR: after a decision the photos can be deleted in one click, and are deleted automatically `kyc_purge_days` after the decision.
-- Only the decision, the badge and the timestamps stay.

alter table public.profiles add column if not exists badge text check (badge in ('student', 'merchant', 'lodge_agent', 'alumni'));
alter table public.profiles add column if not exists badge_at timestamptz;
alter table public.profiles add column if not exists location_id uuid references public.locations (id) on delete set null;
alter table public.businesses add column if not exists badge text check (badge in ('student', 'merchant', 'lodge_agent', 'alumni'));

-- A signed-in person can never give themselves a badge (same rule as the role).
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
  end if;
  return new;
end;
$$;

insert into public.platform_settings (key, value) values
  ('kyc_required_sellers',          'true'::jsonb),   -- new stores wait for KYC approval before they can publish
  ('kyc_purge_days',                '30'::jsonb),     -- ID photos are deleted this many days after the decision
  ('roommate_expiry_days',          '14'::jsonb),
  ('approval_required_roommates',   'false'::jsonb)
on conflict (key) do nothing;

create table if not exists public.verifications (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references public.profiles (id) on delete cascade,
  kind             text not null check (kind in ('student', 'merchant', 'lodge_agent')),
  status           text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  id_type          text not null check (id_type in ('student_id', 'smart_card', 'fees_receipt', 'nin', 'drivers_license', 'voters_card', 'passport')),
  -- paths inside the private `kyc-docs` bucket: <user id>/<file>. Set to null when the photos are deleted.
  id_path          text,
  selfie_path      text,
  extra_path       text,
  details          text check (details is null or char_length(btrim(details)) between 5 and 500),
  consent_at       timestamptz not null,
  rejection_reason text check (rejection_reason is null or char_length(rejection_reason) <= 500),
  reviewed_by      uuid,
  decided_at       timestamptz,
  purge_at         timestamptz,
  docs_deleted_at  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint verifications_docs_chk check (docs_deleted_at is not null or (id_path is not null and selfie_path is not null)),
  constraint verifications_decision_chk check ((status = 'pending') = (decided_at is null)),
  constraint verifications_reason_chk check (status <> 'rejected' or rejection_reason is not null)
);

create unique index if not exists verifications_one_pending_uidx on public.verifications (user_id) where status = 'pending';
create index if not exists verifications_user_idx on public.verifications (user_id, created_at desc);
create index if not exists verifications_queue_idx on public.verifications (created_at, id) where status = 'pending';
create index if not exists verifications_purge_idx on public.verifications (purge_at) where docs_deleted_at is null and decided_at is not null;

drop trigger if exists verifications_set_updated_at on public.verifications;
create trigger verifications_set_updated_at before update on public.verifications for each row execute function public.set_updated_at();

alter table public.verifications enable row level security;
drop policy if exists verifications_select_own on public.verifications;
create policy verifications_select_own on public.verifications for select to authenticated using (user_id = auth.uid());
drop policy if exists verifications_select_admin on public.verifications;
create policy verifications_select_admin on public.verifications for select to authenticated using (public.is_admin());

-- Private bucket: a signed-in person may only ADD files inside their own folder. Nobody can list, read or delete through the browser;
-- the backend (service role) makes signed links for admins and deletes the files. Skipped on plain Postgres.
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not found, skipping kyc-docs bucket';
    return;
  end if;
  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('kyc-docs', 'kyc-docs', false, 5242880, array['image/webp', 'image/jpeg', 'image/png'])
  on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

  execute 'drop policy if exists "kyc docs: own folder insert" on storage.objects';
  execute $p$create policy "kyc docs: own folder insert" on storage.objects
    for insert to authenticated
    with check (bucket_id = 'kyc-docs' and (storage.foldername(name))[1] = auth.uid()::text)$p$;
end $$;

-- ---------------------------------------------------------------------------------------------------
-- decide_verification: the admin's decision, in one locked step.
--   approve: badge on the person; badge on their store; a store waiting for KYC becomes active
--   reject : the reason is kept so the person can fix it and resubmit
-- Both start the purge clock for the photos. Returns approved | rejected | noop (already decided or missing).
-- ---------------------------------------------------------------------------------------------------
create or replace function public.decide_verification(p_id uuid, p_approve boolean, p_admin uuid, p_reason text, p_purge_days integer)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v record;
begin
  select * into v from public.verifications where id = p_id for update;
  if not found or v.status <> 'pending' then return 'noop'; end if;
  if not p_approve and (p_reason is null or char_length(btrim(p_reason)) < 5) then raise exception 'reason_required'; end if;

  update public.verifications
     set status = case when p_approve then 'approved' else 'rejected' end,
         rejection_reason = case when p_approve then null else left(btrim(p_reason), 500) end,
         reviewed_by = p_admin, decided_at = now(), purge_at = now() + make_interval(days => greatest(p_purge_days, 1))
   where id = v.id;

  if p_approve then
    -- an Alumni / NYSC badge is a step on from Verified Student, so a student approval never takes it away
    update public.profiles set badge = case when badge = 'alumni' and v.kind = 'student' then 'alumni' else v.kind end, badge_at = now() where id = v.user_id;
    update public.businesses b
       set badge = (select badge from public.profiles where id = v.user_id),
           status = case when b.status = 'pending' then 'active'::public.business_status else b.status end,
           status_reason = case when b.status = 'pending' then null else b.status_reason end
     where b.owner_id = v.user_id and b.kind::text = v.kind;
  end if;
  return case when p_approve then 'approved' else 'rejected' end;
end;
$$;

-- Verified Student -> Alumni / NYSC Corper, with a new home location (a city hub, a state or a campus).
create or replace function public.upgrade_to_alumni(p_user uuid, p_location uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.profiles set badge = 'alumni', badge_at = now(), location_id = p_location where id = p_user and badge = 'student';
  if not found then return false; end if;
  update public.businesses set badge = 'alumni' where owner_id = p_user and badge = 'student';
  return true;
end;
$$;

-- The photos are gone (deleted by the person, an admin or the purge job): forget the paths, keep the decision.
create or replace function public.mark_verification_docs_deleted(p_id uuid)
returns boolean
language sql
set search_path = ''
as $$
  with u as (
    update public.verifications set id_path = null, selfie_path = null, extra_path = null, docs_deleted_at = now()
     where id = p_id and decided_at is not null and docs_deleted_at is null returning 1
  ) select exists (select 1 from u)
$$;

revoke all on function public.decide_verification(uuid, boolean, uuid, text, integer) from public, anon, authenticated;
revoke all on function public.upgrade_to_alumni(uuid, uuid) from public, anon, authenticated;
revoke all on function public.mark_verification_docs_deleted(uuid) from public, anon, authenticated;
