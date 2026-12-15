import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import { priceLines } from '../cart/service.js';
import type { CartLineInput, QuoteLine } from '../cart/types.js';
import { planCheckout } from './plan.js';
import type { CheckoutContact, CheckoutDelivery, Fulfilment } from './types.js';

export interface OutOfStock {
  productId: string;
  valueId: string | null;
  available: number;
}

/** Postgres raised `out_of_stock` (see 021_stock_reservations.sql). The detail says which product or option ran short. */
export function readOutOfStock(err: unknown): OutOfStock | null {
  const e = err as { message?: string; detail?: string };
  if (e?.message !== 'out_of_stock') return null;
  try {
    return JSON.parse(e.detail ?? '{}') as OutOfStock;
  } catch {
    return { productId: '', valueId: null, available: 0 };
  }
}

export interface NewCheckout {
  reference: string;
  idempotencyKey: string;
  buyerId: string | null;
  buyerEmail: string;
  /** The buyer's own store, so a seller cannot buy from themselves. */
  buyerBusinessId: string | null;
  contact: CheckoutContact;
  /** Defaults to delivery, no fee, several sellers allowed (how the first stages worked). */
  fulfilment?: Fulfilment;
  /** Null for a pickup. */
  delivery: CheckoutDelivery | null;
  /** Flat fee per seller order, charged for delivery only. */
  shippingFeeKobo?: number;
  /** True from checkout: one seller per payment (there is no central warehouse). */
  singleSeller?: boolean;
  lines: readonly CartLineInput[];
  fees: { feePercentBps: number; feeFlatKobo: number };
  reservationMinutes: number;
  /** Smallest total Paystack will take. A smaller cart is refused before anything is written. */
  minimumKobo: number;
}

export type CreateResult =
  | { ok: true; checkoutId: string; paymentId: string; totalKobo: number; orders: Array<{ id: string; orderNumber: string }> }
  | { ok: false; reason: 'changed'; lines: QuoteLine[] }
  | { ok: false; reason: 'below_minimum'; totalKobo: number }
  | { ok: false; reason: 'no_pickup' | 'several_sellers' };

export interface CheckoutRow {
  id: string;
  payment_id: string;
  buyer_id: string | null;
  status: 'pending' | 'paid' | 'cancelled';
  cancel_reason: string | null;
  total_kobo: string;
  reference: string;
  payment_status: 'pending' | 'paid' | 'failed';
  authorization_url: string | null;
  created_at: Date;
}

const CHECKOUT_SELECT = `
  select c.id, c.payment_id, c.buyer_id, c.status, c.cancel_reason, c.total_kobo::text as total_kobo, c.created_at,
         p.reference, p.status as payment_status, p.authorization_url
    from public.checkouts c join public.payments p on p.id = c.payment_id`;

export const checkoutRepository = {
  async findByIdempotencyKey(key: string): Promise<CheckoutRow | null> {
    const { rows } = await db().query<CheckoutRow>(`${CHECKOUT_SELECT} where c.idempotency_key = $1`, [key]);
    return rows[0] ?? null;
  },

  async findByReference(reference: string): Promise<CheckoutRow | null> {
    const { rows } = await db().query<CheckoutRow>(`${CHECKOUT_SELECT} where p.reference = $1`, [reference]);
    return rows[0] ?? null;
  },

  async findById(id: string): Promise<CheckoutRow | null> {
    const { rows } = await db().query<CheckoutRow>(`${CHECKOUT_SELECT} where c.id = $1`, [id]);
    return rows[0] ?? null;
  },

  async ordersOf(checkoutId: string): Promise<Array<{ id: string; orderNumber: string }>> {
    const { rows } = await db().query<{ id: string; order_number: string }>('select id, order_number from public.orders where checkout_id = $1 order by created_at, id', [checkoutId]);
    return rows.map((r) => ({ id: r.id, orderNumber: r.order_number }));
  },

  /**
   * One transaction: price the lines (again, inside it), plan one order per seller, then write the payment, the checkout, the
   * orders with their items and first timeline event, and finally take the stock holds. The holds come last so an
   * out_of_stock error undoes everything. What is charged is exactly what was priced inside this transaction.
   */
  async create(n: NewCheckout): Promise<CreateResult> {
    const client = await db().connect();
    try {
      await client.query('begin');

      // Lock the products first, in id order (the same order reserve_stock and set_stock use), BEFORE any insert. Inserting an
      // order item or a hold takes a shared lock on the product row; two buyers who both hold that and then ask for the
      // exclusive lock would deadlock. This also makes pricing read the stock exactly as it will be held.
      const productIds = [...new Set(n.lines.map((l) => l.productId))].sort();
      await client.query('select id from public.products where id = any($1::uuid[]) order by id for update', [productIds]);

      const fresh = await priceLines(n.lines, n.buyerBusinessId, client);
      const feeMode = (id: string) => [...fresh.catalog.values()].find((p) => p.seller.businessId === id)?.seller.feeMode ?? 'absorb';
      const pickupAddressOf = (id: string) => [...fresh.catalog.values()].find((p) => p.seller.businessId === id)?.seller.pickupAddress ?? null;
      const fulfilment = n.fulfilment ?? 'delivery';
      const plan = planCheckout(fresh.lines, feeMode, n.fees, { fulfilment, shippingFeeKobo: n.shippingFeeKobo ?? 0, pickupAddressOf, singleSeller: n.singleSeller ?? false });
      if (!plan.ok) {
        await client.query('rollback');
        if (plan.reason) return { ok: false, reason: plan.reason };
        return { ok: false, reason: 'changed', lines: fresh.lines };
      }
      if (plan.totalKobo < n.minimumKobo) {
        await client.query('rollback');
        return { ok: false, reason: 'below_minimum', totalKobo: plan.totalKobo };
      }

      const payment = await client.query<{ id: string }>(
        `insert into public.payments (reference, purpose, amount_kobo, email, payer_id) values ($1, 'order', $2, $3, $4) returning id`,
        [n.reference, plan.totalKobo, n.contact.email, n.buyerId],
      );
      const paymentId = payment.rows[0]!.id;

      const checkout = await client.query<{ id: string }>(
        `insert into public.checkouts (buyer_id, payment_id, idempotency_key, contact_name, contact_email, contact_phone,
                                       delivery_address, delivery_city, delivery_state, delivery_landmark, delivery_note,
                                       fulfilment, shipping_fee_kobo, subtotal_kobo, service_fee_kobo, total_kobo)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) returning id`,
        [
          n.buyerId, paymentId, n.idempotencyKey, n.contact.name, n.contact.email, n.contact.phone,
          n.delivery?.address ?? null, n.delivery?.city ?? null, n.delivery?.state ?? null, n.delivery?.landmark ?? null, n.delivery?.note ?? null,
          fulfilment, plan.shippingFeeKobo, plan.subtotalKobo, plan.serviceFeeKobo, plan.totalKobo,
        ],
      );
      const checkoutId = checkout.rows[0]!.id;

      const created: Array<{ id: string; orderNumber: string }> = [];
      for (const o of plan.orders) {
        const numberRow = await client.query<{ n: string }>('select public.new_order_number() as n');
        const orderNumber = numberRow.rows[0]!.n;
        const order = await client.query<{ id: string }>(
          `insert into public.orders (order_number, checkout_id, business_id, buyer_id, buyer_email, subtotal_kobo, fee_mode, platform_fee_kobo, service_fee_kobo, fulfilment, shipping_fee_kobo, pickup_address, total_kobo)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
          [orderNumber, checkoutId, o.businessId, n.buyerId, n.buyerEmail, o.subtotalKobo, o.feeMode, o.platformFeeKobo, o.serviceFeeKobo, o.fulfilment, o.shippingFeeKobo, o.pickupAddress, o.totalKobo],
        );
        const orderId = order.rows[0]!.id;
        for (const it of o.items) {
          await client.query(
            `insert into public.order_items (order_id, product_id, title, cover_url, sku, quantity, base_price_kobo, unit_price_kobo, line_total_kobo, selections)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
            [orderId, it.productId, it.title, it.coverUrl, it.sku, it.quantity, it.basePriceKobo, it.unitPriceKobo, it.lineTotalKobo, JSON.stringify(it.selections)],
          );
        }
        await client.query(`insert into public.order_events (order_id, kind, message, actor_id, actor_role) values ($1, 'created', 'Order placed, waiting for payment', $2, $3)`, [orderId, n.buyerId, n.buyerId ? 'buyer' : 'guest']);
        created.push({ id: orderId, orderNumber });
      }

      const holds = plan.orders.flatMap((o) => o.items).map((i) => ({ productId: i.productId, quantity: i.quantity, valueIds: i.selections.map((s) => s.valueId) }));
      await client.query('select public.reserve_stock($1, $2::jsonb, $3)', [checkoutId, JSON.stringify(holds), n.reservationMinutes]);

      await client.query('commit');
      return { ok: true, checkoutId, paymentId, totalKobo: plan.totalKobo, orders: created };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async setAuthorizationUrl(paymentId: string, url: string): Promise<void> {
    await db().query('update public.payments set authorization_url = $2 where id = $1', [paymentId, url]);
  },

  /**
   * Gives up on a checkout that will not be paid: orders cancelled, holds released, payment failed.
   * Only touches what is still unpaid, so calling it on a paid checkout does nothing.
   */
  async cancel(checkoutId: string, reason: string, actorRole: 'system' | 'buyer' = 'system'): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const c = await client.query<{ payment_id: string }>(`update public.checkouts set status = 'cancelled', cancel_reason = $2 where id = $1 and status = 'pending' returning payment_id`, [checkoutId, reason]);
      if (!c.rows[0]) {
        await client.query('rollback');
        return false;
      }
      await client.query(`update public.payments set status = 'failed', gateway_status = $2 where id = $1 and status = 'pending'`, [c.rows[0].payment_id, reason]);
      const orders = await client.query<{ id: string }>(
        `update public.orders set status = 'cancelled', cancelled_at = now(), cancel_reason = $2 where checkout_id = $1 and status = 'pending_payment' returning id`,
        [checkoutId, reason],
      );
      for (const o of orders.rows) {
        await client.query(`insert into public.order_events (order_id, kind, message, actor_role) values ($1, 'cancelled', $2, $3)`, [o.id, reason === 'payment_failed' ? 'Payment failed, order cancelled' : 'Order cancelled, payment was not completed', actorRole]);
      }
      await client.query('select public.release_stock($1)', [checkoutId]);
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
   * The payment is confirmed: deduct the stock (all or nothing) and move every order of the checkout to paid, in ONE transaction.
   *  - returns 'already' when it was done before (webhook and verify can both arrive)
   *  - returns 'out_of_stock' (and changes nothing) when the shelf can no longer cover it: the caller refunds the buyer
   * A checkout we cancelled for a timeout can still be revived by a payment that lands late, as long as stock is left.
   */
  async fulfil(checkoutId: string): Promise<'paid' | 'already' | 'out_of_stock' | 'missing'> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const c = await client.query<{ status: string; cancel_reason: string | null; buyer_id: string | null }>('select status, cancel_reason, buyer_id from public.checkouts where id = $1 for update', [checkoutId]);
      const row = c.rows[0];
      if (!row) {
        await client.query('rollback');
        return 'missing';
      }
      if (row.status === 'paid') {
        await client.query('rollback');
        return 'already';
      }
      // Cancelled by the buyer's own choice is final. Cancelled by us (timeout, failed attempt) can be revived by a late payment.
      if (row.status === 'cancelled' && row.cancel_reason === 'out_of_stock_after_payment') {
        await client.query('rollback');
        return 'already';
      }
      await client.query('select public.settle_stock($1)', [checkoutId]);

      await client.query(`update public.checkouts set status = 'paid', paid_at = now(), cancel_reason = null where id = $1`, [checkoutId]);
      const orders = await client.query<{ id: string }>(
        `update public.orders set status = 'paid', paid_at = now(), cancelled_at = null, cancel_reason = null
          where checkout_id = $1 and status in ('pending_payment', 'cancelled') returning id`,
        [checkoutId],
      );
      for (const o of orders.rows) {
        await client.query(`insert into public.order_events (order_id, kind, message, actor_role) values ($1, 'paid', 'Payment received', 'system')`, [o.id]);
        // Stage 6: the seller's money enters the ledger in the same transaction as the payment, so it can never be paid without being booked.
        await client.query('select public.post_order_sale($1)', [o.id]);
      }
      // The purchase is done, so the buyer's saved cart is emptied in the same transaction. It no longer depends on the buyer
      // coming back to the return page (they may close the Paystack tab), and an old copy can never be merged back at the next login.
      if (row.buyer_id) {
        await client.query('delete from public.cart_items where cart_id in (select id from public.carts where user_id = $1)', [row.buyer_id]);
      }
      await client.query('commit');
      return 'paid';
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      if (readOutOfStock(err)) return 'out_of_stock';
      throw err;
    } finally {
      client.release();
    }
  },

  /** Stock ran out between payment and settlement: cancel the orders so the money can be returned. Refund rows are made by the refunds module. */
  async cancelPaidCheckout(checkoutId: string): Promise<Array<{ id: string; orderNumber: string; totalKobo: number; buyerEmail: string }>> {
    const client = await db().connect();
    try {
      await client.query('begin');
      await client.query(`update public.checkouts set status = 'cancelled', cancel_reason = 'out_of_stock_after_payment' where id = $1 and status <> 'paid'`, [checkoutId]);
      await client.query('select public.release_stock($1)', [checkoutId]);
      const { rows } = await client.query<{ id: string; order_number: string; total_kobo: string; buyer_email: string }>(
        `update public.orders set status = 'cancelled', cancelled_at = now(), cancel_reason = 'out_of_stock_after_payment'
          where checkout_id = $1 and status in ('pending_payment', 'cancelled') returning id, order_number, total_kobo::text as total_kobo, buyer_email::text as buyer_email`,
        [checkoutId],
      );
      for (const o of rows) {
        await client.query(`insert into public.order_events (order_id, kind, message, actor_role) values ($1, 'cancelled', 'An item sold out while you were paying. The order was cancelled and you will be refunded in full', 'system')`, [o.id]);
      }
      await client.query('commit');
      return rows.map((r) => ({ id: r.id, orderNumber: r.order_number, totalKobo: Number(r.total_kobo), buyerEmail: r.buyer_email }));
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  /** Checkouts still waiting for a payment result after `minutes` minutes. The reconcile job asks Paystack about them. */
  async stalePending(minutes: number, limit = 50): Promise<Array<{ id: string; reference: string; createdAt: Date }>> {
    const { rows } = await db().query<{ id: string; reference: string; created_at: Date }>(
      `select c.id, p.reference, c.created_at
         from public.checkouts c join public.payments p on p.id = c.payment_id
        where c.status = 'pending' and c.created_at < now() - make_interval(mins => $1)
        order by c.created_at limit $2`,
      [minutes, limit],
    );
    return rows.map((r) => ({ id: r.id, reference: r.reference, createdAt: r.created_at }));
  },

  /** Cancelled-by-us checkouts whose payment arrived anyway are caught by the webhook; this lists paid payments whose checkout is not paid (repair). */
  async paidPaymentsWithUnpaidCheckout(limit = 50): Promise<Array<{ reference: string }>> {
    const { rows } = await db().query<{ reference: string }>(
      `select p.reference from public.checkouts c join public.payments p on p.id = c.payment_id
        where p.status = 'paid' and c.status <> 'paid' and c.cancel_reason is distinct from 'out_of_stock_after_payment' limit $1`,
      [limit],
    );
    return rows;
  },
};

export type Queryable = Pick<pg.Pool, 'query'>;
