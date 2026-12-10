-- 030_low_stock_alerts.sql
-- Stage 7: the once-per-crossing low-stock alert (PRD 5.7). Idempotent.
--
-- One row per CROSSING. A product (or one variation value) crosses when its tracked stock falls to or below the seller's
-- low_stock_threshold. While that alert stays open further sales do nothing; restocking above the threshold resolves it, and the
-- next drop opens a new one. The partial unique index below is what guarantees "once": two sales landing together can only insert one row.
--
--   notified_at   null until Stage 10's email/push sender claims the alert (claim_low_stock_alerts), so it is sent exactly once
--   resolved_at   set automatically when stock is back above the threshold, tracking is turned off, or the product leaves the shelf
--
-- Every writer of stock (set_stock, checkout deductions, refunds that restock, the product form) is covered because the check runs from
-- triggers on products and variation_values, not from application code.

create table if not exists public.low_stock_alerts (
  id                 uuid primary key default gen_random_uuid(),
  business_id        uuid not null references public.businesses (id) on delete cascade,
  product_id         uuid not null references public.products (id) on delete cascade,
  variation_value_id uuid references public.variation_values (id) on delete cascade,
  variation_label    text,
  quantity_at_alert  integer not null check (quantity_at_alert >= 0),
  threshold          integer not null check (threshold >= 0),
  created_at         timestamptz not null default now(),
  notified_at        timestamptz,
  resolved_at        timestamptz
);

-- At most one OPEN alert per product (or per variation value of it).
create unique index if not exists low_stock_open_uidx
  on public.low_stock_alerts (product_id, (coalesce(variation_value_id, '00000000-0000-0000-0000-000000000000'::uuid)))
  where resolved_at is null;
create index if not exists low_stock_business_open_idx on public.low_stock_alerts (business_id, created_at desc) where resolved_at is null;
create index if not exists low_stock_unnotified_idx on public.low_stock_alerts (created_at, id) where notified_at is null and resolved_at is null;

alter table public.low_stock_alerts enable row level security;
drop policy if exists low_stock_select_owner on public.low_stock_alerts;
create policy low_stock_select_owner on public.low_stock_alerts for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists low_stock_select_admin on public.low_stock_alerts;
create policy low_stock_select_admin on public.low_stock_alerts for select to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------------------------------------
-- refresh_low_stock(product): opens or resolves the alerts of one product and of each of its variation values.
-- A product counts as "on the shelf" while it is pending_review, active, paused or sold_out (the seller's live statuses).
-- ---------------------------------------------------------------------------------------------------
create or replace function public.refresh_low_stock(p_product_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p record;
  v record;
  v_live boolean;
begin
  select id, business_id, track_quantity, stock_quantity, low_stock_threshold, status::text as status into p
    from public.products where id = p_product_id;
  if not found then return; end if;
  v_live := p.track_quantity and p.low_stock_threshold is not null and p.status in ('pending_review', 'active', 'paused', 'sold_out');

  -- the product's own stock
  if v_live and p.stock_quantity is not null and p.stock_quantity <= p.low_stock_threshold then
    insert into public.low_stock_alerts (business_id, product_id, quantity_at_alert, threshold)
    values (p.business_id, p.id, p.stock_quantity, p.low_stock_threshold)
    on conflict do nothing;
  else
    update public.low_stock_alerts set resolved_at = now() where product_id = p.id and variation_value_id is null and resolved_at is null;
  end if;

  -- each counted variation value
  for v in
    select vv.id, vv.quantity, vv.label::text as label
      from public.variation_groups g join public.variation_values vv on vv.group_id = g.id
     where g.product_id = p.id
  loop
    if v_live and v.quantity is not null and v.quantity <= p.low_stock_threshold then
      insert into public.low_stock_alerts (business_id, product_id, variation_value_id, variation_label, quantity_at_alert, threshold)
      values (p.business_id, p.id, v.id, v.label, v.quantity, p.low_stock_threshold)
      on conflict do nothing;
    else
      update public.low_stock_alerts set resolved_at = now() where variation_value_id = v.id and resolved_at is null;
    end if;
  end loop;
end;
$$;
revoke all on function public.refresh_low_stock(uuid) from public, anon, authenticated;

create or replace function public.products_low_stock_trigger()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform public.refresh_low_stock(new.id);
  return null;
end;
$$;

drop trigger if exists products_low_stock on public.products;
create trigger products_low_stock
  after insert or update of stock_quantity, low_stock_threshold, track_quantity, status on public.products
  for each row execute function public.products_low_stock_trigger();

create or replace function public.variation_values_low_stock_trigger()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_product uuid;
begin
  select g.product_id into v_product from public.variation_groups g where g.id = new.group_id;
  if v_product is not null then perform public.refresh_low_stock(v_product); end if;
  return null;
end;
$$;

drop trigger if exists variation_values_low_stock on public.variation_values;
create trigger variation_values_low_stock
  after insert or update of quantity on public.variation_values
  for each row execute function public.variation_values_low_stock_trigger();

-- ---------------------------------------------------------------------------------------------------
-- claim_low_stock_alerts(n): hands the oldest unsent open alerts to ONE sender and stamps them, so each alert is sent once even with
-- several workers. Stage 10 (email, push) calls this; nothing is sent from the database.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.claim_low_stock_alerts(p_limit integer default 50)
returns setof public.low_stock_alerts
language sql
set search_path = ''
as $$
  update public.low_stock_alerts a set notified_at = now()
   where a.id in (
     select id from public.low_stock_alerts
      where notified_at is null and resolved_at is null
      order by created_at, id
      limit greatest(p_limit, 1)
      for update skip locked)
  returning a.*
$$;
revoke all on function public.claim_low_stock_alerts(integer) from public, anon, authenticated;

-- One-time catch-up for products that were already low before this migration (safe to repeat: open alerts are never duplicated).
select public.refresh_low_stock(id) from public.products where track_quantity and low_stock_threshold is not null;
