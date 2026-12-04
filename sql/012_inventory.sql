-- 012_inventory.sql
-- Stock history and the one function that changes stock levels. Idempotent.
-- Rule: stock is only ever changed through set_stock (a single locked transaction), never read-then-write
-- from the app. Stage 5 adds the reservation and sale deduction functions next to it.

do $$ begin
  create type public.inventory_movement_kind as enum ('initial', 'sale', 'restock', 'adjustment', 'reservation_release');
exception when duplicate_object then null;
end $$;

-- History log. Rows are never edited (UPDATE is blocked). DELETE stays possible so a draft product can be removed.
create table if not exists public.inventory_movements (
  id                 uuid primary key default gen_random_uuid(),
  product_id         uuid not null references public.products (id) on delete cascade,
  variation_value_id uuid,            -- no foreign key on purpose: the history survives a value being removed
  variation_label    text,
  kind               public.inventory_movement_kind not null,
  delta              integer not null,
  quantity_after     integer not null check (quantity_after >= 0),
  note               text check (note is null or char_length(note) <= 300),
  actor_id           uuid,
  created_at         timestamptz not null default now()
);

create index if not exists inventory_movements_product_idx on public.inventory_movements (product_id, created_at desc);

drop trigger if exists inventory_movements_no_update on public.inventory_movements;
create trigger inventory_movements_no_update
  before update on public.inventory_movements
  for each row execute function public.forbid_update_delete();

alter table public.inventory_movements enable row level security;

drop policy if exists inventory_movements_select_owner on public.inventory_movements;
create policy inventory_movements_select_owner on public.inventory_movements
  for select to authenticated using (
    exists (
      select 1 from public.products p join public.businesses b on b.id = p.business_id
       where p.id = product_id and b.owner_id = auth.uid()
    )
  );

drop policy if exists inventory_movements_select_admin on public.inventory_movements;
create policy inventory_movements_select_admin on public.inventory_movements
  for select to authenticated using (public.is_admin());

-- Sets the stock of a product (p_variation_value_id null) or of one variation value to an absolute quantity.
--  * locks the row first (select ... for update), so two writers cannot interleave
--  * writes one movement with the real delta (the first value ever set is recorded as 'initial')
--  * for products: tracked stock reaching 0 flips an active product to sold_out, and restocking from 0 flips a
--    sold_out product back to active. A product the seller marked as sold out by hand with stock left stays sold out.
-- Returns the new quantity. Does nothing (and returns it) when the quantity is unchanged.
create or replace function public.set_stock(
  p_product_id         uuid,
  p_variation_value_id uuid,
  p_quantity           integer,
  p_kind               public.inventory_movement_kind default 'adjustment',
  p_note               text default null,
  p_actor_id           uuid default null
)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  old_qty  integer;
  v_label  text;
  v_status public.product_status;
  v_track  boolean;
begin
  if p_quantity is null or p_quantity < 0 then
    raise exception 'stock cannot be negative' using errcode = 'check_violation';
  end if;

  if p_variation_value_id is null then
    select stock_quantity, status, track_quantity into old_qty, v_status, v_track
      from public.products where id = p_product_id for update;
    if not found then raise exception 'product not found' using errcode = 'no_data_found'; end if;
    if old_qty is not distinct from p_quantity then return p_quantity; end if;

    update public.products
       set stock_quantity = p_quantity,
           status = case
             when v_track and p_quantity = 0 and v_status = 'active' then 'sold_out'::public.product_status
             when v_track and p_quantity > 0 and coalesce(old_qty, 0) = 0 and v_status = 'sold_out' then 'active'::public.product_status
             else status
           end
     where id = p_product_id;
  else
    perform 1 from public.products where id = p_product_id for update; -- same lock order as the product branch
    select v.quantity, v.label::text into old_qty, v_label
      from public.variation_values v join public.variation_groups g on g.id = v.group_id
     where v.id = p_variation_value_id and g.product_id = p_product_id for update of v;
    if not found then raise exception 'variation value not found on this product' using errcode = 'no_data_found'; end if;
    if old_qty is not distinct from p_quantity then return p_quantity; end if;
    update public.variation_values set quantity = p_quantity where id = p_variation_value_id;
  end if;

  insert into public.inventory_movements (product_id, variation_value_id, variation_label, kind, delta, quantity_after, note, actor_id)
  values (
    p_product_id, p_variation_value_id, v_label,
    case when old_qty is null then 'initial'::public.inventory_movement_kind else p_kind end,
    p_quantity - coalesce(old_qty, 0), p_quantity, p_note, p_actor_id
  );
  return p_quantity;
end;
$$;

revoke all on function public.set_stock(uuid, uuid, integer, public.inventory_movement_kind, text, uuid) from public, anon, authenticated;
