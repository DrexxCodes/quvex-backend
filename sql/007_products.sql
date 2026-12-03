-- 007_products.sql
-- Core product table plus the triggers that keep categories.product_count honest. Idempotent.
-- Scope note: this is the lean table the catalogue needs (listing, filters, counts). Stage 3 extends it
-- (media, variations, inventory movements) with new numbered files, never by editing this one.

do $$ begin
  create type public.product_status as enum
    ('draft', 'pending_review', 'active', 'rejected', 'paused', 'sold_out', 'archived');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type public.product_condition as enum ('new', 'used', 'refurbished');
exception when duplicate_object then null;
end $$;

create table if not exists public.products (
  id                   uuid primary key default gen_random_uuid(),
  business_id          uuid not null references public.businesses (id) on delete cascade,
  category_id          uuid not null references public.categories (id) on delete restrict,
  sub_category_id      uuid,
  title                text not null check (char_length(btrim(title)) between 3 and 140),
  description          text check (description is null or char_length(description) <= 20000),
  price_kobo           bigint not null check (price_kobo >= 0),
  compare_at_price_kobo bigint check (compare_at_price_kobo is null or compare_at_price_kobo > price_kobo),
  condition            public.product_condition not null default 'new',
  tags                 text[] not null default '{}' check (cardinality(tags) <= 20),
  sku                  text check (sku is null or char_length(sku) <= 64),
  status               public.product_status not null default 'draft',
  track_quantity       boolean not null default false,
  stock_quantity       integer check (stock_quantity is null or stock_quantity >= 0),
  low_stock_threshold  integer check (low_stock_threshold is null or low_stock_threshold >= 0),
  cover_url            text,
  sales_count          integer not null default 0 check (sales_count >= 0),
  published_at         timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  -- the sub category must belong to the product's category (skipped while sub_category_id is null)
  constraint products_sub_category_fk
    foreign key (sub_category_id, category_id) references public.sub_categories (id, category_id)
);

-- "Listed" = visible in the storefront: live (or sold out, shown with a badge) and not hidden by a ban.
create index if not exists products_cat_new_idx
  on public.products (category_id, created_at desc, id desc) where status in ('active', 'sold_out');
create index if not exists products_cat_price_idx
  on public.products (category_id, price_kobo, id) where status in ('active', 'sold_out');
create index if not exists products_cat_popular_idx
  on public.products (category_id, sales_count desc, id desc) where status in ('active', 'sold_out');
create index if not exists products_sub_idx on public.products (sub_category_id) where sub_category_id is not null;
create index if not exists products_business_idx on public.products (business_id, status);
create index if not exists products_title_trgm_idx
  on public.products using gin (lower(title) extensions.gin_trgm_ops);

drop trigger if exists products_set_updated_at on public.products;
create trigger products_set_updated_at
  before update on public.products
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------------------------------
-- product_count maintenance
-- ---------------------------------------------------------------------------------------------------

create or replace function public.product_is_listed(p_status public.product_status, p_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_status in ('active', 'sold_out')
     and exists (select 1 from public.businesses b where b.id = p_business_id and b.status <> 'banned')
$$;

create or replace function public.bump_category_count(p_category_id uuid, p_delta integer)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.categories
     set product_count = greatest(product_count + p_delta, 0)
   where id = p_category_id
$$;

-- Fires on publish, unpublish, approval change, category move and delete.
create or replace function public.products_sync_category_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  was_listed boolean := false;
  is_listed  boolean := false;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    was_listed := public.product_is_listed(old.status, old.business_id);
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    is_listed := public.product_is_listed(new.status, new.business_id);
  end if;

  if tg_op = 'UPDATE' and old.category_id = new.category_id then
    if was_listed and not is_listed then
      perform public.bump_category_count(new.category_id, -1);
    elsif is_listed and not was_listed then
      perform public.bump_category_count(new.category_id, 1);
    end if;
  else
    -- insert, delete, or a move between categories
    if was_listed then perform public.bump_category_count(old.category_id, -1); end if;
    if is_listed then perform public.bump_category_count(new.category_id, 1); end if;
  end if;
  return null;
end;
$$;

drop trigger if exists products_category_count on public.products;
create trigger products_category_count
  after insert or delete or update of status, category_id, business_id on public.products
  for each row execute function public.products_sync_category_count();

-- Rebuilds counts from the truth. p_ids = null means every category. Returns how many rows were corrected.
create or replace function public.recount_categories(p_ids uuid[] default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  corrected integer;
begin
  with truth as (
    select c.id, count(p.id)::integer as n
      from public.categories c
      left join public.products p
        on p.category_id = c.id
       and p.status in ('active', 'sold_out')
       and exists (select 1 from public.businesses b where b.id = p.business_id and b.status <> 'banned')
     where p_ids is null or c.id = any (p_ids)
     group by c.id
  )
  update public.categories c
     set product_count = truth.n
    from truth
   where c.id = truth.id and c.product_count <> truth.n;
  get diagnostics corrected = row_count;
  return corrected;
end;
$$;

revoke all on function public.recount_categories(uuid[]) from public, anon, authenticated;
revoke all on function public.bump_category_count(uuid, integer) from public, anon, authenticated;

-- A ban hides every product of that business, so the counts of the categories it sells in must follow.
create or replace function public.businesses_sync_category_counts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (old.status = 'banned') is distinct from (new.status = 'banned') then
    perform public.recount_categories(
      (select array_agg(distinct p.category_id) from public.products p where p.business_id = new.id)
    );
  end if;
  return null;
end;
$$;

drop trigger if exists businesses_category_counts on public.businesses;
create trigger businesses_category_counts
  after update of status on public.businesses
  for each row execute function public.businesses_sync_category_counts();

-- ---------------------------------------------------------------------------------------------------
-- RLS: writes go through the backend. Reads below.
-- ---------------------------------------------------------------------------------------------------

alter table public.products enable row level security;

drop policy if exists products_select_public on public.products;
create policy products_select_public on public.products
  for select to anon, authenticated using (
    status in ('active', 'sold_out')
    and exists (select 1 from public.businesses b where b.id = business_id and b.status <> 'banned')
    and exists (select 1 from public.categories c where c.id = category_id and c.is_active)
  );

drop policy if exists products_select_owner on public.products;
create policy products_select_owner on public.products
  for select to authenticated using (
    exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
  );

drop policy if exists products_select_admin on public.products;
create policy products_select_admin on public.products
  for select to authenticated using (public.is_admin());
