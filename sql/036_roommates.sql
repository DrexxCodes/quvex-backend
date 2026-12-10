-- 036_roommates.sql
-- Stage 9: Roommate Finder (PRD 5.17), reports and contact logs. Idempotent.
--
-- A Verified Student who has ALREADY paid for an apartment posts a shared-bedspace request. The "apartment is paid" box is self-declared
-- and checked by an admin when the approval toggle is on. Posts expire after `roommate_expiry_days` (free Renew), can be marked Filled,
-- and can be reported. The author's phone and WhatsApp are never in a list or on a post page: a signed-in student asks for them
-- (POST /roommates/:id/contact) and that is logged.
-- Statuses: pending_review, active, rejected, filled, expired, removed.

create or replace function public.new_roommate_ref()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  bytes bytea;
  candidate text;
  i integer;
begin
  loop
    bytes := extensions.gen_random_bytes(6);
    candidate := 'RM-';
    for i in 0..5 loop
      candidate := candidate || substr(alphabet, (get_byte(bytes, i) % 31) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.roommate_posts where ref = candidate);
  end loop;
  return candidate;
end;
$$;

create table if not exists public.roommate_posts (
  id               uuid primary key default gen_random_uuid(),
  ref              text unique,
  author_id        uuid not null references public.profiles (id) on delete cascade,
  status           text not null default 'active'
                     check (status in ('pending_review', 'active', 'rejected', 'filled', 'expired', 'removed')),
  zone_id          uuid not null references public.locations (id) on delete restrict,
  apartment_area   text not null check (char_length(btrim(apartment_area)) between 3 and 120),
  move_in_date     date not null,
  house_notes      text not null default '' check (char_length(house_notes) <= 1500),
  own_gender       text not null check (own_gender in ('male', 'female')),
  preferred_gender text not null check (preferred_gender in ('male', 'female', 'any')),
  -- what the new roommate would pay towards the rent, in kobo (their share for the year)
  rent_split_kobo  bigint not null check (rent_split_kobo between 100 and 100000000000),
  apartment_paid   boolean not null check (apartment_paid),
  contact_phone    text not null check (char_length(contact_phone) between 7 and 20),
  whatsapp         text check (whatsapp is null or char_length(whatsapp) between 7 and 20),
  cover_url        text,
  rejection_reason text check (rejection_reason is null or char_length(rejection_reason) <= 500),
  reviewed_by      uuid,
  reviewed_at      timestamptz,
  published_at     timestamptz,
  expires_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

alter table public.roommate_posts alter column ref set default public.new_roommate_ref();
create index if not exists roommate_feed_idx on public.roommate_posts (published_at desc, id desc) where status = 'active';
create index if not exists roommate_zone_idx on public.roommate_posts (zone_id) where status = 'active';
create index if not exists roommate_author_idx on public.roommate_posts (author_id, created_at desc);
create index if not exists roommate_review_idx on public.roommate_posts (created_at, id) where status = 'pending_review';
create index if not exists roommate_expiry_idx on public.roommate_posts (expires_at) where status = 'active';

drop trigger if exists roommate_posts_set_updated_at on public.roommate_posts;
create trigger roommate_posts_set_updated_at before update on public.roommate_posts for each row execute function public.set_updated_at();

create table if not exists public.roommate_media (
  id         uuid primary key default gen_random_uuid(),
  post_id    uuid not null references public.roommate_posts (id) on delete cascade,
  url        text not null check (char_length(url) between 10 and 1000),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  unique (post_id, url)
);
create index if not exists roommate_media_post_idx on public.roommate_media (post_id, sort_order, created_at);

create or replace function public.sync_roommate_cover()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid := coalesce(new.post_id, old.post_id);
  v_cover text;
begin
  select m.url into v_cover from public.roommate_media m where m.post_id = pid order by m.sort_order, m.created_at, m.id limit 1;
  update public.roommate_posts p set cover_url = v_cover where p.id = pid and p.cover_url is distinct from v_cover;
  return null;
end;
$$;
drop trigger if exists roommate_media_cover on public.roommate_media;
create trigger roommate_media_cover after insert or update of sort_order, url or delete on public.roommate_media for each row execute function public.sync_roommate_cover();

-- Reports (a person flags a post, a lodge, a product or a seller). One report per person per thing. Stage 10 adds the full moderation queue;
-- until then admins handle roommate reports from the roommate screen.
create table if not exists public.reports (
  id          uuid primary key default gen_random_uuid(),
  target_type text not null check (target_type in ('roommate_post', 'lodge', 'product', 'seller')),
  target_id   uuid not null,
  reporter_id uuid not null references public.profiles (id) on delete cascade,
  reason      text not null check (reason in ('scam', 'fake', 'unsafe', 'wrong_info', 'already_taken', 'abuse', 'other')),
  details     text check (details is null or char_length(details) <= 500),
  status      text not null default 'open' check (status in ('open', 'dismissed', 'actioned')),
  handled_by  uuid,
  handled_at  timestamptz,
  created_at  timestamptz not null default now(),
  unique (reporter_id, target_type, target_id)
);
create index if not exists reports_open_idx on public.reports (target_type, created_at, id) where status = 'open';
create index if not exists reports_target_idx on public.reports (target_type, target_id);

-- Who asked for whose phone number, and for lodges that they ticked the agreement first (the "digital inspection slip").
create table if not exists public.contact_logs (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('lodge', 'roommate')),
  target_id  uuid not null,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  agreed_at  timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists contact_logs_target_idx on public.contact_logs (kind, target_id, created_at desc);
create index if not exists contact_logs_user_idx on public.contact_logs (user_id, created_at desc);

-- Live posts older than their date become expired (the author renews for free).
create or replace function public.expire_roommate_posts()
returns integer
language sql
set search_path = ''
as $$
  with x as (
    update public.roommate_posts set status = 'expired' where status = 'active' and expires_at is not null and expires_at <= now() returning 1
  ) select count(*)::integer from x
$$;
revoke all on function public.expire_roommate_posts() from public, anon, authenticated;

-- RLS: reads only. Live posts are public, authors see their own, admins see all. The phone numbers are in these rows, so the
-- table is NOT readable by browsers at all except by the author and admins; the public feed is served by the backend, which leaves them out.
alter table public.roommate_posts enable row level security;
alter table public.roommate_media enable row level security;
alter table public.reports enable row level security;
alter table public.contact_logs enable row level security;

drop policy if exists roommate_posts_select_own on public.roommate_posts;
create policy roommate_posts_select_own on public.roommate_posts for select to authenticated using (author_id = auth.uid());
drop policy if exists roommate_posts_select_admin on public.roommate_posts;
create policy roommate_posts_select_admin on public.roommate_posts for select to authenticated using (public.is_admin());
drop policy if exists roommate_media_select on public.roommate_media;
create policy roommate_media_select on public.roommate_media for select to anon, authenticated using (
  exists (select 1 from public.roommate_posts p where p.id = post_id and p.status = 'active') or exists (select 1 from public.roommate_posts p where p.id = post_id and p.author_id = auth.uid())
);
drop policy if exists reports_select_own on public.reports;
create policy reports_select_own on public.reports for select to authenticated using (reporter_id = auth.uid());
drop policy if exists reports_select_admin on public.reports;
create policy reports_select_admin on public.reports for select to authenticated using (public.is_admin());
drop policy if exists contact_logs_select_admin on public.contact_logs;
create policy contact_logs_select_admin on public.contact_logs for select to authenticated using (public.is_admin());
