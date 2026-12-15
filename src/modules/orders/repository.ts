import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { db } from '../../providers/supabase/index.js';
import type { OrderStatus, SellerAction } from './status.js';
import { SELLER_TRANSITIONS } from './status.js';

export interface OrderRow {
  id: string;
  order_number: string;
  checkout_id: string;
  /** The buyer's one Order ID for the whole purchase (every seller's order in it shares this). */
  checkout_number: string;
  business_id: string;
  store_name: string;
  store_badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null;
  buyer_id: string | null;
  buyer_email: string;
  status: OrderStatus;
  subtotal_kobo: string;
  platform_fee_kobo: string;
  service_fee_kobo: string;
  shipping_fee_kobo: string;
  fulfilment: 'delivery' | 'pickup';
  pickup_address: string | null;
  total_kobo: string;
  refunded_kobo: string;
  fee_mode: string;
  tracking_note: string | null;
  cancel_reason: string | null;
  paid_at: Date | null;
  processing_at: Date | null;
  shipped_at: Date | null;
  delivered_at: Date | null;
  completed_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  created_at_text: string;
  contact_name: string;
  contact_phone: string;
  delivery_address: string | null;
  delivery_city: string | null;
  delivery_state: string | null;
  delivery_landmark: string | null;
  delivery_note: string | null;
  open_refunds: number;
  item_count: number;
  first_item: string | null;
  first_cover: string | null;
}

export interface OrderItemRow {
  id: string;
  order_id: string;
  product_id: string | null;
  title: string;
  cover_url: string | null;
  sku: string | null;
  quantity: number;
  unit_price_kobo: string;
  line_total_kobo: string;
  selections: unknown;
  refunded_quantity: number;
}

export interface OrderEventRow {
  id: string;
  order_id: string;
  kind: string;
  message: string;
  actor_role: string | null;
  created_at: Date;
}

const SELECT = `
  select o.id, o.order_number, o.checkout_id, c.checkout_number, o.business_id, b.store_name, b.badge as store_badge, o.buyer_id, o.buyer_email::text as buyer_email, o.status::text as status,
         o.subtotal_kobo::text as subtotal_kobo, o.platform_fee_kobo::text as platform_fee_kobo, o.service_fee_kobo::text as service_fee_kobo,
         o.shipping_fee_kobo::text as shipping_fee_kobo, o.fulfilment, o.pickup_address,
         o.total_kobo::text as total_kobo, o.refunded_kobo::text as refunded_kobo, o.fee_mode, o.tracking_note, o.cancel_reason,
         o.paid_at, o.processing_at, o.shipped_at, o.delivered_at, o.completed_at, o.cancelled_at, o.created_at, o.created_at::text as created_at_text,
         c.contact_name, c.contact_phone, c.delivery_address, c.delivery_city, c.delivery_state, c.delivery_landmark, c.delivery_note,
         (select count(*)::int from public.refund_requests r where r.order_id = o.id and r.status in ('requested','escalated','processing','failed')) as open_refunds,
         (select coalesce(sum(i.quantity), 0)::int from public.order_items i where i.order_id = o.id) as item_count,
         (select i.title from public.order_items i where i.order_id = o.id order by i.created_at, i.id limit 1) as first_item,
         (select i.cover_url from public.order_items i where i.order_id = o.id order by i.created_at, i.id limit 1) as first_cover
    from public.orders o
    join public.businesses b on b.id = o.business_id
    join public.checkouts c on c.id = o.checkout_id`;

function page(rows: OrderRow[], limit: number) {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { rows: items, nextCursor: more && last ? encodeKeyset({ t: last.created_at_text, id: last.id }) : null };
}

export const ordersRepository = {
  async get(id: string): Promise<OrderRow | null> {
    const { rows } = await db().query<OrderRow>(`${SELECT} where o.id = $1`, [id]);
    return rows[0] ?? null;
  },

  async getByNumber(number: string): Promise<OrderRow | null> {
    const { rows } = await db().query<OrderRow>(`${SELECT} where o.order_number = $1`, [number.trim().toUpperCase()]);
    return rows[0] ?? null;
  },

  async items(orderId: string): Promise<OrderItemRow[]> {
    const { rows } = await db().query<OrderItemRow>(
      `select id, order_id, product_id, title, cover_url, sku, quantity, unit_price_kobo::text as unit_price_kobo, line_total_kobo::text as line_total_kobo, selections, refunded_quantity
         from public.order_items where order_id = $1 order by created_at, id`,
      [orderId],
    );
    return rows;
  },

  async events(orderId: string): Promise<OrderEventRow[]> {
    const { rows } = await db().query<OrderEventRow>(
      `select id, order_id, kind, message, actor_role, created_at from public.order_events where order_id = $1 order by created_at, id`,
      [orderId],
    );
    return rows;
  },

  /** All orders of one checkout (the buyer sees a multi-seller purchase as one list). */
  async ofCheckout(checkoutId: string): Promise<OrderRow[]> {
    const { rows } = await db().query<OrderRow>(`${SELECT} where o.checkout_id = $1 order by o.created_at, o.id`, [checkoutId]);
    return rows;
  },

  async listForBuyer(userId: string, limit: number, cursor: string | undefined) {
    const params: unknown[] = [userId, limit + 1];
    let keyset = '';
    if (cursor) {
      const k = decodeKeyset(cursor);
      params.push(k.t, k.id);
      keyset = 'and (o.created_at, o.id) < ($3::timestamptz, $4::uuid)';
    }
    const { rows } = await db().query<OrderRow>(
      `${SELECT} where o.buyer_id = $1 and o.status <> 'pending_payment' ${keyset} order by o.created_at desc, o.id desc limit $2`,
      params,
    );
    return page(rows, limit);
  },

  async listForSeller(businessId: string, opts: { status?: OrderStatus | undefined; fulfilment?: 'delivery' | 'pickup' | undefined; q?: string | undefined; limit: number; cursor?: string | undefined }) {
    const params: unknown[] = [businessId, opts.limit + 1];
    const where = [`o.business_id = $1`, `o.status <> 'pending_payment'`];
    if (opts.status) {
      params.push(opts.status);
      where.push(`o.status = $${params.length}::public.order_status`);
    }
    if (opts.fulfilment) {
      params.push(opts.fulfilment);
      where.push(`o.fulfilment = $${params.length}`);
    }
    if (opts.q) {
      params.push(`%${opts.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      where.push(`(o.order_number ilike $${params.length} or o.buyer_email::text ilike $${params.length} or c.contact_name ilike $${params.length})`);
    }
    if (opts.cursor) {
      const k = decodeKeyset(opts.cursor);
      params.push(k.t, k.id);
      where.push(`(o.created_at, o.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    const { rows } = await db().query<OrderRow>(`${SELECT} where ${where.join(' and ')} order by o.created_at desc, o.id desc limit $2`, params);
    return page(rows, opts.limit);
  },

  /** Paid orders still to be handed over, split by how the buyer chose to get them. */
  async fulfilmentCounts(businessId: string): Promise<{ pickup: number; delivery: number }> {
    const { rows } = await db().query<{ fulfilment: 'pickup' | 'delivery'; n: number }>(
      `select fulfilment, count(*)::int as n from public.orders where business_id = $1 and status in ('paid', 'processing', 'shipped') group by fulfilment`,
      [businessId],
    );
    const by = Object.fromEntries(rows.map((r) => [r.fulfilment, r.n]));
    return { pickup: by.pickup ?? 0, delivery: by.delivery ?? 0 };
  },

  async sellerCounts(businessId: string): Promise<Record<string, number>> {
    const { rows } = await db().query<{ status: string; n: number }>(
      `select status::text as status, count(*)::int as n from public.orders where business_id = $1 and status <> 'pending_payment' group by status`,
      [businessId],
    );
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  },

  /**
   * One seller step. The UPDATE only matches the expected current status, so a double click or two devices cannot skip a step.
   * Returns false when the order was not in the expected state.
   */
  async advance(orderId: string, businessId: string, action: SellerAction, actorId: string, trackingNote: string | null): Promise<boolean> {
    const t = SELLER_TRANSITIONS[action];
    const col = { paid: 'paid_at', processing: 'processing_at', shipped: 'shipped_at', delivered: 'delivered_at' }[t.to as string];
    const client = await db().connect();
    try {
      await client.query('begin');
      const u = await client.query(
        `update public.orders set status = $4::public.order_status, ${col} = now(), updated_at = now(),
                tracking_note = coalesce($5, tracking_note)
          where id = $1 and business_id = $2 and status = $3::public.order_status`,
        [orderId, businessId, t.from, t.to, trackingNote],
      );
      if (u.rowCount !== 1) {
        await client.query('rollback');
        return false;
      }
      await client.query(`insert into public.order_events (order_id, kind, message, actor_id, actor_role) values ($1, $2, $3, $4, 'seller')`, [
        orderId, t.event, trackingNote ? `${t.message}: ${trackingNote}` : t.message, actorId,
      ]);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  /** The buyer confirms they have the goods. Only from shipped or delivered. */
  async complete(orderId: string, actorId: string | null, role: 'buyer' | 'guest' | 'system', message: string): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const u = await client.query(
        `update public.orders set status = 'completed', completed_at = now(), delivered_at = coalesce(delivered_at, now()), updated_at = now()
          where id = $1 and status in ('shipped', 'delivered')`,
        [orderId],
      );
      if (u.rowCount !== 1) {
        await client.query('rollback');
        return false;
      }
      await client.query(`insert into public.order_events (order_id, kind, message, actor_id, actor_role) values ($1, 'order_completed', $2, $3, $4)`, [orderId, message, actorId, role]);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Job: delivered orders that the buyer neither confirmed nor complained about (no open refund) within `windowDays` are confirmed for them.
   * Shipped orders are never auto-completed (the seller must mark them delivered first).
   */
  async autoComplete(windowDays: number, limit: number): Promise<number> {
    const { rowCount } = await db().query(
      `with due as (
         select o.id from public.orders o
          where o.status = 'delivered' and o.delivered_at < now() - make_interval(days => $1::int)
            and not exists (select 1 from public.refund_requests r where r.order_id = o.id and r.status in ('requested','escalated','processing','failed'))
          order by o.delivered_at limit $2 for update skip locked
       ), up as (
         update public.orders o set status = 'completed', completed_at = now(), updated_at = now() from due where o.id = due.id returning o.id
       )
       insert into public.order_events (order_id, kind, message, actor_role) select id, 'order_completed', 'Confirmed automatically: no confirmation or problem reported within ' || $1::int || ' days of delivery', 'system' from up`,
      [windowDays, limit],
    );
    return rowCount ?? 0;
  },
};
