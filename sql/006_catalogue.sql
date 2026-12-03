-- 006_catalogue.sql
-- Categories and sub categories (Stage 2). Idempotent.
-- `categories.product_count` is a single stored field, kept in step by triggers in 007_products.sql,
-- so the home screen reads every count with one query.

create table if not exists public.categories (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(btrim(name)) between 2 and 60),
  slug          extensions.citext not null unique
                  check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 60),
  description   text check (description is null or char_length(description) <= 300),
  icon          text check (icon is null or icon ~ '^[a-z0-9-]{1,40}$'),  -- key into the frontend icon map
  image_url     text,
  sort_order    integer not null default 0,
  is_active     boolean not null default true,
  product_count integer not null default 0 check (product_count >= 0),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists categories_order_idx on public.categories (sort_order, name);

drop trigger if exists categories_set_updated_at on public.categories;
create trigger categories_set_updated_at
  before update on public.categories
  for each row execute function public.set_updated_at();

create table if not exists public.sub_categories (
  id          uuid primary key default gen_random_uuid(),
  category_id uuid not null references public.categories (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 2 and 60),
  slug        extensions.citext not null
                check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 60),
  sort_order  integer not null default 0,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (category_id, slug),
  -- lets products point at (sub_category_id, category_id) so a sub category can never belong to another category
  unique (id, category_id)
);

create index if not exists sub_categories_order_idx on public.sub_categories (category_id, sort_order, name);

drop trigger if exists sub_categories_set_updated_at on public.sub_categories;
create trigger sub_categories_set_updated_at
  before update on public.sub_categories
  for each row execute function public.set_updated_at();

alter table public.categories enable row level security;
alter table public.sub_categories enable row level security;

-- Public storefront reads active rows only. Admins read everything (the admin screen lists inactive ones too).
drop policy if exists categories_select_public on public.categories;
create policy categories_select_public on public.categories
  for select to anon, authenticated using (is_active);

drop policy if exists categories_select_admin on public.categories;
create policy categories_select_admin on public.categories
  for select to authenticated using (public.is_admin());

drop policy if exists sub_categories_select_public on public.sub_categories;
create policy sub_categories_select_public on public.sub_categories
  for select to anon, authenticated using (
    is_active and exists (select 1 from public.categories c where c.id = category_id and c.is_active)
  );

drop policy if exists sub_categories_select_admin on public.sub_categories;
create policy sub_categories_select_admin on public.sub_categories
  for select to authenticated using (public.is_admin());

-- No insert/update/delete policies: every write goes through the backend (service role bypasses RLS).

-- Live counts: the admin catalogue screen subscribes to category changes (Supabase Realtime).
-- Skipped on plain Postgres where the publication does not exist.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
        where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'categories'
     ) then
    alter publication supabase_realtime add table public.categories;
  end if;
end $$;
