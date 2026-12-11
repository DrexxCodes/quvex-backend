-- 042_checkout_numbers.sql
-- One buyer-facing Order ID for a whole purchase. A cart with items from several sellers still becomes one checkout and one
-- payment, but each seller gets their own order (and order number) to fulfil. The checkout now carries a human number in the
-- same style (QV- + 8 characters) that the buyer sees on every one of those orders. Idempotent.

create or replace function public.new_checkout_number()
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
    -- unique across checkouts AND orders, so one number never means two things when a buyer reads it out
    exit when not exists (select 1 from public.checkouts where checkout_number = candidate)
          and not exists (select 1 from public.orders where order_number = candidate);
  end loop;
  return candidate;
end;
$$;

alter table public.checkouts add column if not exists checkout_number text;
update public.checkouts set checkout_number = public.new_checkout_number() where checkout_number is null;
alter table public.checkouts alter column checkout_number set default public.new_checkout_number();
alter table public.checkouts alter column checkout_number set not null;
create unique index if not exists checkouts_checkout_number_key on public.checkouts (checkout_number);

-- Order numbers must not collide with checkout numbers either.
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
    exit when not exists (select 1 from public.orders where order_number = candidate)
          and not exists (select 1 from public.checkouts where checkout_number = candidate);
  end loop;
  return candidate;
end;
$$;
