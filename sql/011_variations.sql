-- 011_variations.sql
-- Variation groups (Size, Colour, Battery Health, anything) and their values. Idempotent.
-- Pricing rule: unit_price = products.price_kobo + sum(price_adjustment_kobo of each chosen value).
-- Order items snapshot the choice and the computed price (Stage 5), so edits here never change history.

create table if not exists public.variation_groups (
  id         uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  name       extensions.citext not null check (char_length(btrim(name::text)) between 1 and 40),
  required   boolean not null default false,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- deferred so a save can swap two names inside one transaction
  constraint variation_groups_name_uq unique (product_id, name) deferrable initially deferred
);

create index if not exists variation_groups_product_idx on public.variation_groups (product_id, sort_order);

create table if not exists public.variation_values (
  id                    uuid primary key default gen_random_uuid(),
  group_id              uuid not null references public.variation_groups (id) on delete cascade,
  label                 extensions.citext not null check (char_length(btrim(label::text)) between 1 and 60),
  price_adjustment_kobo bigint not null default 0 check (price_adjustment_kobo >= 0 and price_adjustment_kobo <= 100000000000),
  quantity              integer check (quantity is null or quantity >= 0),
  sku_suffix            text check (sku_suffix is null or char_length(sku_suffix) <= 32),
  image_url             text check (image_url is null or char_length(image_url) <= 1000),
  sort_order            integer not null default 0,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint variation_values_label_uq unique (group_id, label) deferrable initially deferred
);

create index if not exists variation_values_group_idx on public.variation_values (group_id, sort_order);

drop trigger if exists variation_groups_set_updated_at on public.variation_groups;
create trigger variation_groups_set_updated_at
  before update on public.variation_groups
  for each row execute function public.set_updated_at();

drop trigger if exists variation_values_set_updated_at on public.variation_values;
create trigger variation_values_set_updated_at
  before update on public.variation_values
  for each row execute function public.set_updated_at();

alter table public.variation_groups enable row level security;
alter table public.variation_values enable row level security;

drop policy if exists variation_groups_select on public.variation_groups;
create policy variation_groups_select on public.variation_groups
  for select to anon, authenticated using (
    exists (select 1 from public.products p where p.id = product_id)
  );

drop policy if exists variation_values_select on public.variation_values;
create policy variation_values_select on public.variation_values
  for select to anon, authenticated using (
    exists (select 1 from public.variation_groups g where g.id = group_id)
  );
