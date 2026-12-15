import { formatKobo } from '../../lib/money.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { db } from '../../providers/supabase/index.js';
import { calculateRefund, REFUNDABLE_STATUSES, refundWindowEnd } from './math.js';
import type { RefundSelection } from './math.js';
import { CLAIMING_STATUSES } from './types.js';
import type { DeciderRole, RefundItem, RefundSource, RefundStatus } from './types.js';

export interface RefundRow {
  id: string;
  order_id: string;
  order_number: string;
  order_status: string;
  business_id: string;
  store_name: string;
  owner_id: string;
  buyer_id: string | null;
  buyer_email: string;
  checkout_id: string;
  payment_reference: string;
  source: RefundSource;
  requested_by: string | null;
  reason: string;
  photos: string[];
  items: RefundItem[];
  amount_kobo: string;
  status: RefundStatus;
  restock: boolean;
  decided_by: string | null;
  decided_role: DeciderRole | null;
  decision_note: string | null;
  decided_at: Date | null;
  escalated_at: Date | null;
  escalation_note: string | null;
  failure_reason: string | null;
  gateway_refund_id: string | null;
  refunded_at: Date | null;
  created_at: Date;
  created_at_text: string;
}

const SELECT = `
  select r.id, r.order_id, o.order_number, o.status::text as order_status, o.business_id, b.store_name, b.owner_id, o.buyer_id, o.buyer_email::text as buyer_email,
         o.checkout_id, p.reference as payment_reference, r.source, r.requested_by, r.reason, r.photos, r.items, r.amount_kobo::text as amount_kobo, r.status, r.restock,
         r.decided_by, r.decided_role, r.decision_note, r.decided_at, r.escalated_at, r.escalation_note, r.failure_reason, r.gateway_refund_id, r.refunded_at,
         r.created_at, r.created_at::text as created_at_text
    from public.refund_requests r
    join public.orders o on o.id = r.order_id
    join public.businesses b on b.id = o.business_id
    join public.checkouts c on c.id = o.checkout_id
    join public.payments p on p.id = c.payment_id`;

export interface OrderRefundContext {
  id: string;
  orderNumber: string;
  status: string;
  businessId: string;
  buyerId: string | null;
  buyerEmail: string;
  checkoutId: string;
  paymentReference: string;
  subtotalKobo: number;
  serviceFeeKobo: number;
  paidAt: Date | null;
  deliveredAt: Date | null;
}

export type CreateRefundResult =
  | { ok: true; id: string; amountKobo: number }
  | { ok: false; code: 'NOT_REFUNDABLE' | 'REFUND_WINDOW_CLOSED' | 'INVALID_SELECTION'; message: string };

export interface NewRefund {
  orderId: string;
  source: RefundSource;
  requestedBy: string | null;
  requesterEmail: string | null;
  reason: string;
  photos: string[];
  /** Which items and how many. 'all' = everything that is still left on the order. */
  selection: RefundSelection[] | 'all';
  restock?: boolean;
  /** Buyers are held to the refund window. Admin and system refunds are not. */
  windowDays: number | null;
  /** An order we cancelled ourselves (sold out after payment) is refundable although its status is cancelled. */
  allowCancelled?: boolean;
}

export const refundsRepository = {
  async orderContext(orderId: string): Promise<OrderRefundContext | null> {
    const { rows } = await db().query(
      `select o.id, o.order_number, o.status::text as status, o.business_id, o.buyer_id, o.buyer_email::text as buyer_email, o.checkout_id, p.reference,
              o.subtotal_kobo::text as subtotal, o.service_fee_kobo::text as fee, o.paid_at, o.delivered_at
         from public.orders o join public.checkouts c on c.id = o.checkout_id join public.payments p on p.id = c.payment_id where o.id = $1`,
      [orderId],
    );
    const r = rows[0];
    return r
      ? { id: r.id, orderNumber: r.order_number, status: r.status, businessId: r.business_id, buyerId: r.buyer_id, buyerEmail: r.buyer_email, checkoutId: r.checkout_id, paymentReference: r.reference, subtotalKobo: Number(r.subtotal), serviceFeeKobo: Number(r.fee), paidAt: r.paid_at, deliveredAt: r.delivered_at }
      : null;
  },

  /**
   * Creates a refund request. The order row is locked first, so two requests for the same units queue up and the second one
   * sees the first one's claim. Units claimed by a request that is requested, escalated, processing or refunded cannot be claimed again.
   */
  async create(n: NewRefund): Promise<CreateRefundResult> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const o = await client.query(
        `select status::text as status, subtotal_kobo::text as subtotal, service_fee_kobo::text as fee, shipping_fee_kobo::text as shipping, paid_at, delivered_at
           from public.orders where id = $1 for update`,
        [n.orderId],
      );
      const order = o.rows[0];
      const refundable = order && ((REFUNDABLE_STATUSES as readonly string[]).includes(order.status) || (n.allowCancelled && order.status === 'cancelled'));
      if (!refundable) {
        await client.query('rollback');
        return { ok: false, code: 'NOT_REFUNDABLE', message: 'This order cannot be refunded.' };
      }
      if (n.windowDays !== null) {
        const end = refundWindowEnd({ paidAt: order.paid_at, deliveredAt: order.delivered_at }, n.windowDays);
        if (!end || Date.now() > end.getTime()) {
          await client.query('rollback');
          return { ok: false, code: 'REFUND_WINDOW_CLOSED', message: `The ${n.windowDays}-day refund window for this order has closed.` };
        }
      }

      const items = await client.query<{ id: string; title: string; quantity: number; unit: string }>(
        'select id, title, quantity, unit_price_kobo::text as unit from public.order_items where order_id = $1 order by created_at, id',
        [n.orderId],
      );
      const claimed = await client.query<{ id: string; q: string }>(
        `select (e ->> 'orderItemId') as id, sum((e ->> 'quantity')::integer)::text as q
           from public.refund_requests r, jsonb_array_elements(r.items) e
          where r.order_id = $1 and r.status = any($2::text[]) group by 1`,
        [n.orderId, CLAIMING_STATUSES],
      );
      const claimedBy = new Map(claimed.rows.map((r) => [r.id, Number(r.q)]));
      const open = await client.query<{ amount: string | null }>('select sum(amount_kobo)::text as amount from public.refund_requests where order_id = $1 and status = any($2::text[])', [n.orderId, CLAIMING_STATUSES]);

      const refundable_items = items.rows.map((i) => ({ id: i.id, quantity: i.quantity, unitPriceKobo: Number(i.unit), claimedQuantity: claimedBy.get(i.id) ?? 0 }));
      const goodsClaimed = refundable_items.reduce((sum, i) => sum + i.unitPriceKobo * i.claimedQuantity, 0);
      const serviceFeeClaimedKobo = Math.max(0, Number(open.rows[0]?.amount ?? 0) - goodsClaimed);

      const selection =
        n.selection === 'all'
          ? refundable_items.filter((i) => i.quantity - i.claimedQuantity > 0).map((i) => ({ orderItemId: i.id, quantity: i.quantity - i.claimedQuantity }))
          : n.selection;
      const calc = calculateRefund({ subtotalKobo: Number(order.subtotal), serviceFeeKobo: Number(order.fee), serviceFeeClaimedKobo, shippingFeeKobo: Number(order.shipping) }, refundable_items, selection);
      if (!calc.ok) {
        await client.query('rollback');
        return { ok: false, code: 'INVALID_SELECTION', message: calc.message };
      }

      const titles = new Map(items.rows.map((i) => [i.id, i.title]));
      const stored: RefundItem[] = selection.map((s) => ({ orderItemId: s.orderItemId, quantity: s.quantity, title: titles.get(s.orderItemId) ?? '' }));
      const ins = await client.query<{ id: string }>(
        `insert into public.refund_requests (order_id, source, requested_by, requester_email, reason, photos, items, amount_kobo, restock)
         values ($1, $2, $3, $4, $5, $6::text[], $7::jsonb, $8, $9) returning id`,
        [n.orderId, n.source, n.requestedBy, n.requesterEmail, n.reason, n.photos, JSON.stringify(stored), calc.amountKobo, n.restock ?? false],
      );
      const who = n.source === 'buyer' ? 'Refund requested' : n.source === 'admin' ? 'Refund started by Quvex' : 'Refund started automatically';
      await client.query(
        `insert into public.order_events (order_id, kind, message, actor_id, actor_role) values ($1, 'refund_requested', $2, $3, $4)`,
        [n.orderId, `${who}: ${formatKobo(calc.amountKobo)}`, n.requestedBy, n.source === 'buyer' ? (n.requestedBy ? 'buyer' : 'guest') : n.source],
      );
      await client.query('commit');
      return { ok: true, id: ins.rows[0]!.id, amountKobo: calc.amountKobo };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async get(id: string): Promise<RefundRow | null> {
    const { rows } = await db().query<RefundRow>(`${SELECT} where r.id = $1`, [id]);
    return rows[0] ?? null;
  },

  async listForOrders(orderIds: readonly string[]): Promise<RefundRow[]> {
    if (!orderIds.length) return [];
    const { rows } = await db().query<RefundRow>(`${SELECT} where r.order_id = any($1::uuid[]) order by r.created_at desc, r.id desc`, [orderIds]);
    return rows;
  },

  /**
   * Moves a request from one of `from` to a new status in one statement, so two people deciding at once cannot both win.
   * Returns the status it had before, or null when it was not in a `from` status.
   */
  async transition(
    id: string,
    from: readonly RefundStatus[],
    to: RefundStatus,
    patch: { decidedBy?: string | null; decidedRole?: DeciderRole | null; decisionNote?: string | null; restock?: boolean; escalationNote?: string | null; failureReason?: string | null; escalate?: boolean; decide?: boolean },
    event?: { kind: string; message: string; actorId: string | null; actorRole: 'buyer' | 'guest' | 'seller' | 'admin' | 'system' },
  ): Promise<RefundStatus | null> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ previous: RefundStatus; order_id: string }>(
        `with old as (select id, status, order_id from public.refund_requests where id = $1 for update)
         update public.refund_requests r set
                status = $3::text,
                decided_by    = case when $4::boolean then $5::uuid else r.decided_by end,
                decided_role  = case when $4::boolean then $6::text else r.decided_role end,
                decision_note = case when $4::boolean then $7::text else r.decision_note end,
                decided_at    = case when $4::boolean then now() else r.decided_at end,
                restock       = coalesce($8::boolean, r.restock),
                escalated_at  = case when $9::boolean then now() else r.escalated_at end,
                escalation_note = case when $9::boolean then $10::text else r.escalation_note end,
                failure_reason = $11::text
           from old where r.id = old.id and r.status = any($2::text[])
        returning old.status as previous, old.order_id`,
        [id, from, to, patch.decide ?? false, patch.decidedBy ?? null, patch.decidedRole ?? null, patch.decisionNote ?? null, patch.restock ?? null, patch.escalate ?? false, patch.escalationNote ?? null, patch.failureReason ?? null],
      );
      if (!rows[0]) {
        await client.query('rollback');
        return null;
      }
      if (event) {
        await client.query(`insert into public.order_events (order_id, kind, message, actor_id, actor_role) values ($1, $2, $3, $4, $5)`, [rows[0].order_id, event.kind, event.message, event.actorId, event.actorRole]);
      }
      await client.query('commit');
      return rows[0].previous;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async setGateway(id: string, gatewayRefundId: string): Promise<void> {
    await db().query('update public.refund_requests set gateway_refund_id = $2 where id = $1', [id, gatewayRefundId || null]);
  },

  /** The refund Paystack is talking about: by its id when we stored one, otherwise by payment reference and amount. */
  async findProcessing(q: { gatewayRefundId?: string | undefined; paymentReference?: string | undefined; amountKobo?: number | undefined }): Promise<RefundRow | null> {
    const { rows } = await db().query<RefundRow>(
      `${SELECT} where r.status = 'processing'
          and (($1::text is not null and r.gateway_refund_id = $1) or ($2::text is not null and p.reference = $2 and r.amount_kobo = $3))
        order by (r.gateway_refund_id = $1) desc nulls last, r.created_at limit 1`,
      [q.gatewayRefundId ?? null, q.paymentReference ?? null, q.amountKobo ?? null],
    );
    return rows[0] ?? null;
  },

  /**
   * Paystack confirmed the refund: mark it refunded, count the units on the order items, add to the order's and the payment's
   * refunded totals, move the order to `refunded` when every unit is back, and put units on the shelf when restock was chosen.
   * One transaction, and only from `processing`, so a repeated webhook does nothing.
   */
  async finalize(id: string): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const r = (await client.query<{ order_id: string; items: RefundItem[]; amount: string; restock: boolean; status: string }>(
        'select order_id, items, amount_kobo::text as amount, restock, status from public.refund_requests where id = $1 for update', [id])).rows[0];
      if (!r || r.status !== 'processing') {
        await client.query('rollback');
        return false;
      }
      await client.query(`update public.refund_requests set status = 'refunded', refunded_at = now(), failure_reason = null where id = $1`, [id]);
      for (const it of r.items) {
        await client.query('update public.order_items set refunded_quantity = refunded_quantity + $2 where id = $1', [it.orderItemId, it.quantity]);
        if (r.restock) await client.query('select public.restock_order_item($1, $2, $3)', [it.orderItemId, it.quantity, 'Refund restock']);
      }
      await client.query('update public.orders set refunded_kobo = refunded_kobo + $2 where id = $1', [r.order_id, r.amount]);
      await client.query(
        `update public.payments set refunded_kobo = refunded_kobo + $2
          where id = (select c.payment_id from public.checkouts c join public.orders o on o.checkout_id = c.id where o.id = $1)`,
        [r.order_id, r.amount],
      );
      const all = await client.query<{ done: boolean }>('select bool_and(refunded_quantity = quantity) as done from public.order_items where order_id = $1', [r.order_id]);
      if (all.rows[0]?.done) await client.query(`update public.orders set status = 'refunded' where id = $1`, [r.order_id]);
      await client.query('select public.post_order_refund($1)', [id]); // Stage 6: take the refund (and the fee share) back off the seller's ledger
      await client.query(`insert into public.order_events (order_id, kind, message, actor_role) values ($1, 'refunded', $2, 'system')`, [r.order_id, `Refund of ${formatKobo(Number(r.amount))} sent back to the buyer`]);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  /** Number of refunds waiting on this store: what its owner still has to answer. */
  async countOpenForBusiness(businessId: string): Promise<number> {
    const { rows } = await db().query<{ n: string }>(
      `select count(*)::text as n from public.refund_requests r join public.orders o on o.id = r.order_id where o.business_id = $1 and r.status = 'requested'`,
      [businessId],
    );
    return Number(rows[0]?.n ?? 0);
  },

  async countEscalated(): Promise<number> {
    const { rows } = await db().query<{ n: string }>(`select count(*)::text as n from public.refund_requests where status in ('escalated', 'failed')`);
    return Number(rows[0]?.n ?? 0);
  },

  /** Admin queue. `queue`: needs_decision = escalated or failed to start, open = anything not finished, history = refunded, rejected, withdrawn. */
  async listAdmin(queue: 'needs_decision' | 'open' | 'history', limit: number, cursor: string | undefined): Promise<{ rows: RefundRow[]; nextCursor: string | null }> {
    const statuses: RefundStatus[] = queue === 'needs_decision' ? ['escalated', 'failed'] : queue === 'open' ? ['requested', 'escalated', 'processing', 'failed'] : ['refunded', 'rejected', 'withdrawn'];
    const params: unknown[] = [statuses, limit + 1];
    let keyset = '';
    if (cursor) {
      const k = decodeKeyset(cursor);
      params.push(k.t, k.id);
      keyset = 'and (r.created_at, r.id) < ($3::timestamptz, $4::uuid)';
    }
    const { rows } = await db().query<RefundRow>(`${SELECT} where r.status = any($1::text[]) ${keyset} order by r.created_at desc, r.id desc limit $2`, params);
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return { rows: page, nextCursor: more && last ? encodeKeyset({ t: last.created_at_text, id: last.id }) : null };
  },
};
