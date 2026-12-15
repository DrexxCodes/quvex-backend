-- 047_shipping_pickup.sql
-- Delivery or pickup, and the admin-set shipping fee. Idempotent.
--  * businesses.pickup_address   where a buyer collects an order. Pickup is only offered when a seller has filled it in.
--  * checkouts / orders          which way the buyer chose, the flat shipping fee that was charged (a snapshot, 0 for pickup),
--                                and for orders the pickup address as it was at checkout.
--  * totals                      total = subtotal + service fee + shipping fee. The whole total (shipping included) is booked as the
--                                sale by post_order_sale, so the seller keeps the shipping fee; the platform fee is still worked out on the subtotal only.
--  * checkouts.delivery_*        may be empty for a pickup.
--  * platform_settings           shipping_fee_kobo: one flat fee per seller order, set by an admin (0 = delivery is free).

alter table public.businesses add column if not exists pickup_address text;
do $$ begin
  alter table public.businesses add constraint businesses_pickup_address_chk
    check (pickup_address is null or char_length(btrim(pickup_address)) between 5 and 200);
exception when duplicate_object then null;
end $$;

alter table public.checkouts add column if not exists fulfilment text not null default 'delivery';
alter table public.checkouts add column if not exists shipping_fee_kobo bigint not null default 0;
do $$ begin
  alter table public.checkouts add constraint checkouts_fulfilment_chk check (fulfilment in ('delivery', 'pickup'));
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.checkouts add constraint checkouts_shipping_nonneg_chk check (shipping_fee_kobo >= 0);
exception when duplicate_object then null;
end $$;

alter table public.checkouts alter column delivery_address drop not null;
alter table public.checkouts alter column delivery_city drop not null;
alter table public.checkouts alter column delivery_state drop not null;
do $$ begin
  alter table public.checkouts add constraint checkouts_delivery_present_chk
    check (fulfilment = 'pickup' or (delivery_address is not null and delivery_city is not null and delivery_state is not null));
exception when duplicate_object then null;
end $$;

alter table public.checkouts drop constraint if exists checkouts_total_chk;
alter table public.checkouts add constraint checkouts_total_chk check (total_kobo = subtotal_kobo + service_fee_kobo + shipping_fee_kobo);

alter table public.orders add column if not exists fulfilment text not null default 'delivery';
alter table public.orders add column if not exists shipping_fee_kobo bigint not null default 0;
alter table public.orders add column if not exists pickup_address text;
do $$ begin
  alter table public.orders add constraint orders_fulfilment_chk check (fulfilment in ('delivery', 'pickup'));
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.orders add constraint orders_shipping_nonneg_chk check (shipping_fee_kobo >= 0);
exception when duplicate_object then null;
end $$;

alter table public.orders drop constraint if exists orders_total_chk;
alter table public.orders add constraint orders_total_chk check (total_kobo = subtotal_kobo + service_fee_kobo + shipping_fee_kobo);

create index if not exists orders_business_fulfilment_idx on public.orders (business_id, fulfilment) where status <> 'pending_payment';

insert into public.platform_settings (key, value) values ('shipping_fee_kobo', '0'::jsonb) on conflict (key) do nothing;
