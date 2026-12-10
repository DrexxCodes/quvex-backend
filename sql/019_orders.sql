-- 019_orders.sql
-- Stage 5: checkouts, orders (one per seller), order items and the order timeline. Idempotent.
--  * checkout: one buyer purchase = ONE Paystack payment. It holds the contact and delivery details.
--  * orders: the backend splits a checkout into one order per seller. Each is settled on its own (Stage 6 ledger).
--  * order_items snapshot the title, photo, chosen options and the computed unit price, so later product edits never change history.
-- Money is integer kobo, NGN only. Guests have buyer_id null and reach their order through a signed link (see modules/orders/tokens.ts).

do $$ begin
  create type public.order_status as enum
    ('pending_payment', 'paid', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'disputed');
exception when duplicate_object then null;
end $$;

-- Store level fee choice (PRD 5.7). The seller screen for it arrives in Stage 6; until then every store absorbs the fee.
alter table public.businesses add column if not exists fee_mode text not null default 'absorb';
do $$ begin
  alter table public.businesses add constraint businesses_fee_mode_chk check (fee_mode in ('absorb', 'pass'));
exception when duplicate_object then null;
end $$;

-- Order payments share the payments table with the upload fee.
alter table public.payments drop constraint if exists payments_purpose_check;
alter table public.payments add constraint payments_purpose_check check (purpose in ('upload_fee', 'order'));
alter table public.payments add column if not exists refunded_kobo bigint not null default 0 check (refunded_kobo >= 0);

create table if not exists public.checkouts (
  id               uuid primary key default gen_random_uuid(),
  buyer_id         uuid references public.profiles (id) on delete set null,
  payment_id       uuid not null unique references public.payments (id) on delete restrict,
  -- the browser sends one random key per Pay click, so a double tap or a retry returns the same checkout
  idempotency_key  text unique check (idempotency_key is null or char_length(idempotency_key) between 8 and 100),
  status           text not null default 'pending' check (status in ('pending', 'paid', 'cancelled')),
  contact_name     text not null check (char_length(btrim(contact_name)) between 2 and 80),
  contact_email    extensions.citext not null,
  contact_phone    text not null check (char_length(contact_phone) between 7 and 20),
  delivery_address text not null check (char_length(btrim(delivery_address)) between 5 and 200),
  delivery_city    text not null check (char_length(btrim(delivery_city)) between 2 and 80),
  delivery_state   text not null check (char_length(btrim(delivery_state)) between 2 and 60),
  delivery_landmark text check (delivery_landmark is null or char_length(delivery_landmark) <= 120),
  delivery_note    text check (delivery_note is null or char_length(delivery_note) <= 300),
  subtotal_kobo    bigint not null check (subtotal_kobo > 0),
  service_fee_kobo bigint not null default 0 check (service_fee_kobo >= 0),
  total_kobo       bigint not null check (total_kobo > 0),
  cancel_reason    text,
  paid_at          timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint checkouts_total_chk check (total_kobo = subtotal_kobo + service_fee_kobo)
);

create index if not exists checkouts_buyer_idx on public.checkouts (buyer_id, created_at desc, id desc) where buyer_id is not null;
create index if not exists checkouts_pending_idx on public.checkouts (created_at) where status = 'pending';

drop trigger if exists checkouts_set_updated_at on public.checkouts;
create trigger checkouts_set_updated_at before update on public.checkouts for each row execute function public.set_updated_at();

-- Human order numbers: QV- plus 8 characters without look-alikes (no 0, O, 1, I, L).
create or replace function public.new_order_number()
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
    bytes := extensions.gen_random_bytes(8);
    candidate := 'QV-';
    for i in 0..7 loop
      candidate := candidate || substr(alphabet, (get_byte(bytes, i) % 31) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.orders where order_number = candidate);
  end loop;
  return candidate;
end;
$$;

create table if not exists public.orders (
  id               uuid primary key default gen_random_uuid(),
  order_number     text not null unique,
  checkout_id      uuid not null references public.checkouts (id) on delete cascade,
  business_id      uuid not null references public.businesses (id) on delete restrict,
  buyer_id         uuid references public.profiles (id) on delete set null,
  buyer_email      extensions.citext not null,
  status           public.order_status not null default 'pending_payment',
  subtotal_kobo    bigint not null check (subtotal_kobo > 0),
  -- snapshot of the fee rule at checkout (PRD 5.7): fee = subtotal * pct + flat, in integer kobo
  fee_mode         text not null default 'absorb' check (fee_mode in ('absorb', 'pass')),
  platform_fee_kobo bigint not null default 0 check (platform_fee_kobo >= 0),
  service_fee_kobo bigint not null default 0 check (service_fee_kobo >= 0),
  total_kobo       bigint not null check (total_kobo > 0),
  refunded_kobo    bigint not null default 0 check (refunded_kobo >= 0 and refunded_kobo <= total_kobo),
  tracking_note    text check (tracking_note is null or char_length(tracking_note) <= 300),
  cancel_reason    text,
  paid_at          timestamptz,
  processing_at    timestamptz,
  shipped_at       timestamptz,
  delivered_at     timestamptz,
  completed_at     timestamptz,
  cancelled_at     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint orders_total_chk check (total_kobo = subtotal_kobo + service_fee_kobo),
  unique (checkout_id, business_id)
);

create index if not exists orders_business_idx on public.orders (business_id, created_at desc, id desc);
create index if not exists orders_business_status_idx on public.orders (business_id, status);
create index if not exists orders_buyer_idx on public.orders (buyer_id, created_at desc) where buyer_id is not null;
create index if not exists orders_checkout_idx on public.orders (checkout_id);
create index if not exists orders_delivered_idx on public.orders (delivered_at) where status = 'delivered';

drop trigger if exists orders_set_updated_at on public.orders;
create trigger orders_set_updated_at before update on public.orders for each row execute function public.set_updated_at();

create table if not exists public.order_items (
  id                uuid primary key default gen_random_uuid(),
  order_id          uuid not null references public.orders (id) on delete cascade,
  -- no cascade: deleting a product must not erase what a buyer bought
  product_id        uuid references public.products (id) on delete set null,
  title             text not null,
  cover_url         text,
  sku               text,
  quantity          integer not null check (quantity between 1 and 99),
  base_price_kobo   bigint not null check (base_price_kobo >= 0),
  -- unit_price = base + sum(adjustments of the chosen options) (PRD 5.4), computed by the server
  unit_price_kobo   bigint not null check (unit_price_kobo >= 0),
  line_total_kobo   bigint not null check (line_total_kobo >= 0),
  -- [{ "groupId", "group", "valueId", "label", "adjustmentKobo" }]
  selections        jsonb not null default '[]'::jsonb,
  refunded_quantity integer not null default 0,
  created_at        timestamptz not null default now(),
  constraint order_items_line_chk check (line_total_kobo = unit_price_kobo * quantity),
  constraint order_items_refunded_chk check (refunded_quantity between 0 and quantity)
);

create index if not exists order_items_order_idx on public.order_items (order_id);
create index if not exists order_items_product_idx on public.order_items (product_id) where product_id is not null;

-- Timeline. Insert-only: a correction is a new event.
create table if not exists public.order_events (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references public.orders (id) on delete cascade,
  kind       text not null check (kind ~ '^[a-z_]+$'),
  message    text not null check (char_length(message) <= 300),
  actor_id   uuid,
  actor_role text check (actor_role is null or actor_role in ('buyer', 'guest', 'seller', 'admin', 'system')),
  created_at timestamptz not null default now()
);

create index if not exists order_events_order_idx on public.order_events (order_id, created_at, id);

drop trigger if exists order_events_insert_only on public.order_events;
create trigger order_events_insert_only before update or delete on public.order_events for each row execute function public.forbid_update_delete();

-- ---------------------------------------------------------------------------------------------------
-- RLS: reads only. Every write goes through the backend.
-- ---------------------------------------------------------------------------------------------------
alter table public.checkouts enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.order_events enable row level security;

drop policy if exists checkouts_select_buyer on public.checkouts;
create policy checkouts_select_buyer on public.checkouts for select to authenticated using (buyer_id = auth.uid());
drop policy if exists checkouts_select_admin on public.checkouts;
create policy checkouts_select_admin on public.checkouts for select to authenticated using (public.is_admin());

drop policy if exists orders_select_buyer on public.orders;
create policy orders_select_buyer on public.orders for select to authenticated using (buyer_id = auth.uid());
drop policy if exists orders_select_seller on public.orders;
create policy orders_select_seller on public.orders for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists orders_select_admin on public.orders;
create policy orders_select_admin on public.orders for select to authenticated using (public.is_admin());

drop policy if exists order_items_select on public.order_items;
create policy order_items_select on public.order_items for select to authenticated using (
  exists (select 1 from public.orders o where o.id = order_id)   -- the orders policies run inside this subquery
);
drop policy if exists order_events_select on public.order_events;
create policy order_events_select on public.order_events for select to authenticated using (
  exists (select 1 from public.orders o where o.id = order_id)
);

drop policy if exists payments_select_buyer on public.payments;
create policy payments_select_buyer on public.payments for select to authenticated using (purpose = 'order' and payer_id = auth.uid());
