-- 021_stock_reservations.sql
-- Stage 5: stock reservations and the atomic sale deduction. Idempotent.
--
-- The rule that makes overselling impossible: stock is checked and held INSIDE one Postgres function, after locking
-- the product row (select ... for update). Two buyers racing for the last unit queue up on that lock, and the second one
-- sees the first one's reservation. The app never reads stock and then writes it.
--
--   reserve_stock    at checkout: hold the quantities for reservation_minutes (default 15)
--   settle_stock     when the payment succeeds: turn the holds into real deductions (all or nothing)
--   release_stock    when a checkout is cancelled or fails: free the holds
--   expire_reservations  the sweep job: mark overdue holds as expired (availability already ignores them by time)
--   restock_order_item   after a refund when the seller or admin chose to put the units back
--
-- Lock order is always: product rows (sorted by id), then variation value rows (sorted by id). set_stock locks in the
-- same order, so the functions cannot deadlock each other.
--
-- What is counted:
--   * a tracked product (track_quantity) is limited by products.stock_quantity
--   * a variation value with a quantity is limited by variation_values.quantity (null = not counted)
--   both can apply to one line ("together with", PRD 5.4). An untracked product is always purchasable.

do $$ begin
  create type public.reservation_status as enum ('active', 'converted', 'released', 'expired');
exception when duplicate_object then null;
end $$;

create table if not exists public.stock_reservations (
  id                 uuid primary key default gen_random_uuid(),
  checkout_id        uuid not null references public.checkouts (id) on delete cascade,
  product_id         uuid not null references public.products (id) on delete cascade,
  -- null = the product level hold; set = the hold on one variation value (no foreign key: history survives a value being removed)
  variation_value_id uuid,
  quantity           integer not null check (quantity > 0),
  status             public.reservation_status not null default 'active',
  expires_at         timestamptz not null,
  created_at         timestamptz not null default now(),
  resolved_at        timestamptz
);

create index if not exists stock_reservations_product_idx on public.stock_reservations (product_id, status, expires_at) where variation_value_id is null;
create index if not exists stock_reservations_value_idx on public.stock_reservations (variation_value_id, status, expires_at) where variation_value_id is not null;
create index if not exists stock_reservations_checkout_idx on public.stock_reservations (checkout_id);
create index if not exists stock_reservations_sweep_idx on public.stock_reservations (expires_at) where status = 'active';

alter table public.stock_reservations enable row level security;
-- No policies: only the backend's own connection reads or writes reservations.
revoke all on public.stock_reservations from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------
-- reserve_stock(checkout, lines, minutes)
-- p_lines: [{ "productId": uuid, "quantity": int, "valueIds": [uuid, ...] }]. Same product on two lines is summed.
-- Raises 'out_of_stock' (detail = JSON with productId, valueId and what is available) and changes nothing.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.reserve_stock(p_checkout_id uuid, p_lines jsonb, p_minutes integer)
returns void
language plpgsql
set search_path = ''
as $$
declare
  r         record;
  v_status  public.product_status;
  v_track   boolean;
  v_stock   integer;
  v_held    integer;
  v_qty     integer;
  v_expires timestamptz := now() + make_interval(mins => greatest(p_minutes, 1));
begin
  -- 1. product level, in id order
  for r in
    select (l ->> 'productId')::uuid as product_id, sum((l ->> 'quantity')::integer)::integer as need
      from jsonb_array_elements(p_lines) l
     group by 1
     order by 1
  loop
    select status, track_quantity, stock_quantity into v_status, v_track, v_stock
      from public.products where id = r.product_id for update;
    if not found or v_status <> 'active' then
      raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', null, 'available', 0)::text;
    end if;

    if v_track then
      select coalesce(sum(quantity), 0) into v_held
        from public.stock_reservations
       where product_id = r.product_id and variation_value_id is null and status = 'active' and expires_at > now();
      if coalesce(v_stock, 0) - v_held < r.need then
        raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', null, 'available', greatest(coalesce(v_stock, 0) - v_held, 0))::text;
      end if;
    end if;

    -- always hold at product level (an untracked product still needs the row so settle_stock can count the sale)
    insert into public.stock_reservations (checkout_id, product_id, variation_value_id, quantity, expires_at)
    values (p_checkout_id, r.product_id, null, r.need, v_expires);
  end loop;

  -- 2. variation values, in id order
  for r in
    select (l ->> 'productId')::uuid as product_id, v.value_id::uuid as value_id, sum((l ->> 'quantity')::integer)::integer as need
      from jsonb_array_elements(p_lines) l
     cross join lateral jsonb_array_elements_text(coalesce(l -> 'valueIds', '[]'::jsonb)) as v(value_id)
     group by 1, 2
     order by 2
  loop
    select vv.quantity into v_qty
      from public.variation_values vv join public.variation_groups g on g.id = vv.group_id
     where vv.id = r.value_id and g.product_id = r.product_id
       for update of vv;
    if not found then
      raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', r.value_id, 'available', 0)::text;
    end if;

    if v_qty is not null then
      select coalesce(sum(quantity), 0) into v_held
        from public.stock_reservations
       where variation_value_id = r.value_id and status = 'active' and expires_at > now();
      if v_qty - v_held < r.need then
        raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', r.value_id, 'available', greatest(v_qty - v_held, 0))::text;
      end if;
    end if;

    insert into public.stock_reservations (checkout_id, product_id, variation_value_id, quantity, expires_at)
    values (p_checkout_id, r.product_id, r.value_id, r.need, v_expires);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- settle_stock(checkout): the payment succeeded. Deducts every held quantity in one go (all or nothing) and marks
-- the holds converted. Works on holds that are active, expired or released: a payment that lands late still deserves
-- its stock when there is some. Raises 'out_of_stock' (nothing deducted) when the shelf cannot cover it any more;
-- the caller then refunds the buyer. Calling it twice is safe: converted holds are skipped.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.settle_stock(p_checkout_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  r        record;
  v_track  boolean;
  v_stock  integer;
  v_held   integer;
  v_qty    integer;
  v_label  text;
  v_note   text;
begin
  -- pass 1: lock and verify everything before touching anything
  for r in
    select product_id, null::uuid as value_id, sum(quantity)::integer as need
      from public.stock_reservations
     where checkout_id = p_checkout_id and status <> 'converted' and variation_value_id is null
     group by product_id
     order by product_id
  loop
    select track_quantity, stock_quantity into v_track, v_stock from public.products where id = r.product_id for update;
    if not found then
      raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', null, 'available', 0)::text;
    end if;
    if v_track then
      -- other buyers' live holds count against the shelf, this checkout's own holds do not
      select coalesce(sum(quantity), 0) into v_held
        from public.stock_reservations
       where product_id = r.product_id and variation_value_id is null and status = 'active' and expires_at > now() and checkout_id <> p_checkout_id;
      if coalesce(v_stock, 0) - v_held < r.need then
        raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', null, 'available', greatest(coalesce(v_stock, 0) - v_held, 0))::text;
      end if;
    end if;
  end loop;

  for r in
    select product_id, variation_value_id as value_id, sum(quantity)::integer as need
      from public.stock_reservations
     where checkout_id = p_checkout_id and status <> 'converted' and variation_value_id is not null
     group by product_id, variation_value_id
     order by variation_value_id
  loop
    select vv.quantity into v_qty
      from public.variation_values vv join public.variation_groups g on g.id = vv.group_id
     where vv.id = r.value_id and g.product_id = r.product_id
       for update of vv;
    if not found then
      raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', r.value_id, 'available', 0)::text;
    end if;
    if v_qty is not null then
      select coalesce(sum(quantity), 0) into v_held
        from public.stock_reservations
       where variation_value_id = r.value_id and status = 'active' and expires_at > now() and checkout_id <> p_checkout_id;
      if v_qty - v_held < r.need then
        raise exception 'out_of_stock' using detail = json_build_object('productId', r.product_id, 'valueId', r.value_id, 'available', greatest(v_qty - v_held, 0))::text;
      end if;
    end if;
  end loop;

  -- pass 2: everything fits, deduct (set_stock writes the movement and flips sold_out)
  for r in
    select product_id, sum(quantity)::integer as need
      from public.stock_reservations
     where checkout_id = p_checkout_id and status <> 'converted' and variation_value_id is null
     group by product_id
     order by product_id
  loop
    select string_agg(o.order_number, ', ') into v_note
      from public.orders o
     where o.checkout_id = p_checkout_id
       and exists (select 1 from public.order_items oi where oi.order_id = o.id and oi.product_id = r.product_id);
    select track_quantity, stock_quantity into v_track, v_stock from public.products where id = r.product_id;
    if v_track then
      perform public.set_stock(r.product_id, null, coalesce(v_stock, 0) - r.need, 'sale', 'Sold in order ' || coalesce(v_note, ''), null);
    end if;
    update public.products set sales_count = sales_count + r.need where id = r.product_id;
  end loop;

  for r in
    select product_id, variation_value_id as value_id, sum(quantity)::integer as need
      from public.stock_reservations
     where checkout_id = p_checkout_id and status <> 'converted' and variation_value_id is not null
     group by product_id, variation_value_id
     order by variation_value_id
  loop
    select vv.quantity, vv.label::text into v_qty, v_label from public.variation_values vv where vv.id = r.value_id;
    if v_qty is not null then
      select string_agg(o.order_number, ', ') into v_note
        from public.orders o
       where o.checkout_id = p_checkout_id
         and exists (select 1 from public.order_items oi where oi.order_id = o.id and oi.product_id = r.product_id);
      perform public.set_stock(r.product_id, r.value_id, v_qty - r.need, 'sale', 'Sold in order ' || coalesce(v_note, ''), null);
    end if;
  end loop;

  update public.stock_reservations set status = 'converted', resolved_at = now()
   where checkout_id = p_checkout_id and status <> 'converted';
end;
$$;

-- Frees the holds of a checkout that will not be paid. Holds already converted stay converted.
create or replace function public.release_stock(p_checkout_id uuid)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  n integer;
begin
  update public.stock_reservations set status = 'released', resolved_at = now()
   where checkout_id = p_checkout_id and status in ('active', 'expired');
  get diagnostics n = row_count;
  return n;
end;
$$;

-- The sweep: overdue holds become 'expired'. Availability already ignores them by time, this keeps the table honest.
create or replace function public.expire_reservations()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  n integer;
begin
  update public.stock_reservations set status = 'expired', resolved_at = now()
   where status = 'active' and expires_at <= now();
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Puts refunded units back on the shelf: the product (when tracked) and every chosen variation value that counts stock.
create or replace function public.restock_order_item(p_order_item_id uuid, p_quantity integer, p_note text default null)
returns void
language plpgsql
set search_path = ''
as $$
declare
  it      record;
  sel     record;
  v_track boolean;
  v_stock integer;
  v_qty   integer;
begin
  select product_id, selections into it from public.order_items where id = p_order_item_id;
  if not found or it.product_id is null then return; end if;   -- the product no longer exists: nothing to restock

  select track_quantity, stock_quantity into v_track, v_stock from public.products where id = it.product_id for update;
  if not found then return; end if;
  if v_track then
    perform public.set_stock(it.product_id, null, coalesce(v_stock, 0) + p_quantity, 'restock', p_note, null);
  end if;

  for sel in
    select (s ->> 'valueId')::uuid as value_id from jsonb_array_elements(it.selections) s order by 1
  loop
    select vv.quantity into v_qty
      from public.variation_values vv join public.variation_groups g on g.id = vv.group_id
     where vv.id = sel.value_id and g.product_id = it.product_id for update of vv;
    if found and v_qty is not null then
      perform public.set_stock(it.product_id, sel.value_id, v_qty + p_quantity, 'restock', p_note, null);
    end if;
  end loop;
end;
$$;

revoke all on function public.reserve_stock(uuid, jsonb, integer) from public, anon, authenticated;
revoke all on function public.settle_stock(uuid) from public, anon, authenticated;
revoke all on function public.release_stock(uuid) from public, anon, authenticated;
revoke all on function public.expire_reservations() from public, anon, authenticated;
revoke all on function public.restock_order_item(uuid, integer, text) from public, anon, authenticated;
