-- 031_lodge_listings.sql
-- Stage 8: lodge listings (PRD 5.9) and their media. Idempotent.
--
-- A lodge is a single-unit listing: one room or flat that one student rents. It is not a product (no stock, no variations),
-- so it has its own table. Money is integer kobo. The three itemised parts the PRD names are stored separately and the
-- total is generated from them, so the total can never disagree with its parts:
--   annual_rent_kobo + caution_fee_kobo + agency_fee_kobo = total_kobo
-- Statuses:
--   draft           the agent is still filling it in
--   pending_review  waiting for an admin (only when the approval toggle for lodges is on)
--   active          live, can be paid for
--   rejected        an admin said no, with a reason; the agent can edit and resubmit
--   paused          the agent hid it for now
--   rented          an escrow holds or has released money for it, or the agent marked it rented
--   expired         `expires_at` passed; the agent renews it for free
--   archived        removed from view
-- Location is plain text for now (state, institution, campus, zone). Stage 9 adds the managed locations hierarchy and links to it.
-- Media (photos, one short video) lives in the existing `product-media` bucket and the same own-folder rule.

create table if not exists public.lodge_listings (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete restrict,
  slug             text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) between 3 and 120),
  title            text not null check (char_length(btrim(title)) between 3 and 120),
  description      text not null default '' check (char_length(description) <= 5000),
  status           text not null default 'draft'
                     check (status in ('draft', 'pending_review', 'active', 'rejected', 'paused', 'rented', 'expired', 'archived')),
  room_type        text check (room_type is null or room_type in ('single_room', 'self_contain', 'shared_room', 'two_bedroom', 'three_bedroom', 'flat', 'other')),
  annual_rent_kobo bigint not null default 0 check (annual_rent_kobo between 0 and 100000000000),
  caution_fee_kobo bigint not null default 0 check (caution_fee_kobo between 0 and 100000000000),
  agency_fee_kobo  bigint not null default 0 check (agency_fee_kobo between 0 and 100000000000),
  total_kobo       bigint generated always as (annual_rent_kobo + caution_fee_kobo + agency_fee_kobo) stored,
  state            text check (state is null or char_length(btrim(state)) between 2 and 60),
  institution      text check (institution is null or char_length(btrim(institution)) between 2 and 80),
  campus           text check (campus is null or char_length(btrim(campus)) between 2 and 80),
  zone             text check (zone is null or char_length(btrim(zone)) between 2 and 80),
  address          text check (address is null or char_length(address) <= 200),
  amenities        text[] not null default '{}' check (cardinality(amenities) <= 20),
  cover_url        text,
  rejection_reason text,
  submitted_at     timestamptz,
  reviewed_at      timestamptz,
  reviewed_by      uuid,
  published_at     timestamptz,
  expires_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  -- anything in front of buyers needs a price, a state and a zone (photos are checked by the backend, which can see the media)
  constraint lodge_live_chk check (
    status in ('draft', 'rejected', 'archived')
    or (annual_rent_kobo > 0 and state is not null and zone is not null)
  )
);

create index if not exists lodge_listings_business_idx on public.lodge_listings (business_id, updated_at desc, id desc);
create index if not exists lodge_listings_browse_idx on public.lodge_listings (published_at desc, id desc) where status = 'active';
create index if not exists lodge_listings_status_idx on public.lodge_listings (status, submitted_at) where status in ('pending_review', 'active');
create index if not exists lodge_listings_expiry_idx on public.lodge_listings (expires_at) where status = 'active';
create index if not exists lodge_listings_zone_idx on public.lodge_listings (lower(campus), lower(zone)) where status = 'active';
create index if not exists lodge_listings_title_trgm_idx on public.lodge_listings using gin (lower(title) extensions.gin_trgm_ops);

drop trigger if exists lodge_listings_set_updated_at on public.lodge_listings;
create trigger lodge_listings_set_updated_at
  before update on public.lodge_listings
  for each row execute function public.set_updated_at();

create table if not exists public.lodge_media (
  id         uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.lodge_listings (id) on delete cascade,
  kind       public.media_kind not null default 'image',
  url        text not null check (char_length(url) between 10 and 1000),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  unique (listing_id, url)
);

create index if not exists lodge_media_listing_idx on public.lodge_media (listing_id, sort_order, created_at);
-- the PRD asks for one short video per lodge
create unique index if not exists lodge_media_one_video_idx on public.lodge_media (listing_id) where kind = 'video';

-- The first image is the cover, mirrored onto the listing so browse queries never join the media table.
create or replace function public.sync_lodge_cover()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  lid uuid := coalesce(new.listing_id, old.listing_id);
  v_cover text;
begin
  select m.url into v_cover from public.lodge_media m
   where m.listing_id = lid and m.kind = 'image'
   order by m.sort_order, m.created_at, m.id limit 1;
  update public.lodge_listings l set cover_url = v_cover where l.id = lid and l.cover_url is distinct from v_cover;
  return null;
end;
$$;

drop trigger if exists lodge_media_cover on public.lodge_media;
create trigger lodge_media_cover
  after insert or update of sort_order, kind, url or delete on public.lodge_media
  for each row execute function public.sync_lodge_cover();

-- ---------------------------------------------------------------------------------------------------
-- RLS: reads only, a second wall behind the backend. Public sees live lodges of stores that are not banned.
-- ---------------------------------------------------------------------------------------------------
alter table public.lodge_listings enable row level security;
alter table public.lodge_media enable row level security;

drop policy if exists lodge_listings_select_public on public.lodge_listings;
create policy lodge_listings_select_public on public.lodge_listings
  for select to anon, authenticated using (
    status = 'active'
    and exists (select 1 from public.businesses b where b.id = business_id and b.status <> 'banned')
  );

drop policy if exists lodge_listings_select_owner on public.lodge_listings;
create policy lodge_listings_select_owner on public.lodge_listings
  for select to authenticated using (
    exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
  );

drop policy if exists lodge_listings_select_admin on public.lodge_listings;
create policy lodge_listings_select_admin on public.lodge_listings
  for select to authenticated using (public.is_admin());

-- Media is visible exactly when its listing is (the listing policies run inside this subquery).
drop policy if exists lodge_media_select on public.lodge_media;
create policy lodge_media_select on public.lodge_media
  for select to anon, authenticated using (
    exists (select 1 from public.lodge_listings l where l.id = listing_id)
  );

-- No insert, update or delete policies: every write goes through the backend.
