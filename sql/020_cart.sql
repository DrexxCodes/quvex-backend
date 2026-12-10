-- 020_cart.sql
-- Stage 5: the saved cart of a signed-in buyer. Guests keep their cart in the browser; on login the two are merged
-- (POST /cart/merge). A cart line is a product, the chosen variation values and a quantity. Prices are NEVER stored
-- here: every view and every checkout reprices from the product, so an old cart can never buy at an old price. Idempotent.

create table if not exists public.carts (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null unique references public.profiles (id) on delete cascade,
  updated_at timestamptz not null default now()
);

create table if not exists public.cart_items (
  id                  uuid primary key default gen_random_uuid(),
  cart_id             uuid not null references public.carts (id) on delete cascade,
  product_id          uuid not null references public.products (id) on delete cascade,
  -- the chosen variation values, sorted, so the same choice is always the same line
  variation_value_ids uuid[] not null default '{}' check (cardinality(variation_value_ids) <= 10),
  -- sorted ids joined with commas: the uniqueness key (arrays do not compare well in a unique constraint on every version)
  variation_key       text not null default '',
  quantity            integer not null check (quantity between 1 and 99),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (cart_id, product_id, variation_key)
);

create index if not exists cart_items_cart_idx on public.cart_items (cart_id, created_at);

drop trigger if exists cart_items_set_updated_at on public.cart_items;
create trigger cart_items_set_updated_at before update on public.cart_items for each row execute function public.set_updated_at();

alter table public.carts enable row level security;
alter table public.cart_items enable row level security;

drop policy if exists carts_select_own on public.carts;
create policy carts_select_own on public.carts for select to authenticated using (user_id = auth.uid());
drop policy if exists cart_items_select_own on public.cart_items;
create policy cart_items_select_own on public.cart_items for select to authenticated using (
  exists (select 1 from public.carts c where c.id = cart_id and c.user_id = auth.uid())
);
-- No write policies: the backend replaces and merges carts.
