-- 010_product_media.sql
-- Images and an optional video per product. The first image (by sort_order) is the cover and is mirrored onto
-- products.cover_url by a trigger, so listing queries never join this table. Idempotent.

do $$ begin
  create type public.media_kind as enum ('image', 'video');
exception when duplicate_object then null;
end $$;

create table if not exists public.product_media (
  id         uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  kind       public.media_kind not null default 'image',
  url        text not null check (char_length(url) between 10 and 1000),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  unique (product_id, url)
);

create index if not exists product_media_product_idx on public.product_media (product_id, sort_order, created_at);
-- one video per product
create unique index if not exists product_media_one_video_idx on public.product_media (product_id) where kind = 'video';

create or replace function public.sync_product_cover()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid := coalesce(new.product_id, old.product_id);
begin
  update public.products p
     set cover_url = (
           select m.url from public.product_media m
            where m.product_id = pid and m.kind = 'image'
            order by m.sort_order, m.created_at, m.id
            limit 1)
   where p.id = pid
     and p.cover_url is distinct from (
           select m.url from public.product_media m
            where m.product_id = pid and m.kind = 'image'
            order by m.sort_order, m.created_at, m.id
            limit 1);
  return null;
end;
$$;

drop trigger if exists product_media_cover on public.product_media;
create trigger product_media_cover
  after insert or update of sort_order, kind, url or delete on public.product_media
  for each row execute function public.sync_product_cover();

alter table public.product_media enable row level security;

-- Media is visible exactly when its product is (the products policies run inside this subquery).
drop policy if exists product_media_select on public.product_media;
create policy product_media_select on public.product_media
  for select to anon, authenticated using (
    exists (select 1 from public.products p where p.id = product_id)
  );

-- No insert/update/delete policies: writes go through the backend.
