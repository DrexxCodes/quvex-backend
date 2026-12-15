import { notFound, conflict, unprocessable } from '../../lib/errors.js';
import { REFUNDABLE_STATUSES, refundWindowEnd } from '../refunds/math.js';
import { refundsRepository } from '../refunds/repository.js';
import { reviewsRepository } from '../reviews/repository.js';
import { canEditReview, ownReviewView } from '../reviews/rules.js';
import { toView } from '../refunds/service.js';
import { settingsService } from '../settings/service.js';
import { buyerRole } from './access.js';
import type { BuyerAccess } from './access.js';
import { ordersRepository as repo } from './repository.js';
import type { OrderRow } from './repository.js';
import { CONFIRMABLE, REVIEWABLE, nextSellerAction } from './status.js';
import type { SellerAction } from './status.js';

const owner = (o: OrderRow) => ({ buyerId: o.buyer_id, checkoutId: o.checkout_id });
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const toSummary = (o: OrderRow, withBuyer = false) => ({
  id: o.id, orderNumber: o.order_number, checkoutId: o.checkout_id, checkoutNumber: o.checkout_number, status: o.status, storeName: o.store_name, storeBadge: o.store_badge, totalKobo: Number(o.total_kobo), refundedKobo: Number(o.refunded_kobo), fulfilment: o.fulfilment, shippingFeeKobo: Number(o.shipping_fee_kobo),
  itemCount: o.item_count, firstItem: o.first_item, firstCover: o.first_cover, openRefunds: o.open_refunds, createdAt: o.created_at.toISOString(),
  ...(withBuyer ? { buyerEmail: o.buyer_email, contactName: o.contact_name } : {}),
});

async function detail(o: OrderRow, perspective: 'buyer' | 'seller' | 'admin') {
  const settings = await settingsService.getAll();
  const [items, events, refunds, review] = await Promise.all([repo.items(o.id), repo.events(o.id), refundsRepository.listForOrders([o.id]), reviewsRepository.forOrder(o.id)]);
  const end = refundWindowEnd({ paidAt: o.paid_at, deliveredAt: o.delivered_at }, settings.refundWindowDays);
  const refundable = (REFUNDABLE_STATUSES as readonly string[]).includes(o.status);
  const allRefunded = items.every((i) => i.refunded_quantity >= i.quantity);
  return {
    id: o.id, orderNumber: o.order_number, checkoutId: o.checkout_id, checkoutNumber: o.checkout_number, status: o.status, storeName: o.store_name, storeBadge: o.store_badge,
    subtotalKobo: Number(o.subtotal_kobo), serviceFeeKobo: Number(o.service_fee_kobo), shippingFeeKobo: Number(o.shipping_fee_kobo), totalKobo: Number(o.total_kobo), refundedKobo: Number(o.refunded_kobo),
    fulfilment: o.fulfilment, pickupAddress: o.pickup_address,
    trackingNote: o.tracking_note, createdAt: o.created_at.toISOString(), paidAt: iso(o.paid_at), shippedAt: iso(o.shipped_at), deliveredAt: iso(o.delivered_at), completedAt: iso(o.completed_at),
    contact: { name: o.contact_name, email: o.buyer_email, phone: o.contact_phone },
    delivery: o.fulfilment === 'pickup' || !o.delivery_address ? null : { address: o.delivery_address, city: o.delivery_city ?? '', state: o.delivery_state ?? '', landmark: o.delivery_landmark, note: o.delivery_note },
    items: items.map((i) => ({
      id: i.id, productId: i.product_id, title: i.title, coverUrl: i.cover_url, sku: i.sku, quantity: i.quantity, unitPriceKobo: Number(i.unit_price_kobo),
      lineTotalKobo: Number(i.line_total_kobo), selections: (i.selections as never) ?? [], refundedQuantity: i.refunded_quantity,
    })),
    events: events.map((e) => ({ id: e.id, kind: e.kind, message: e.message, actorRole: e.actor_role, createdAt: e.created_at.toISOString() })),
    refunds: refunds.map((r) => toView(r, settings.refundSellerResponseDays)),
    review: ownReviewView(review, perspective, settings.reviewEditWindowHours),
    ...(perspective === 'seller' ? { sellerNetKobo: Number(o.total_kobo) - Number(o.platform_fee_kobo) } : {}),
    can: {
      review: perspective === 'buyer' && !review && (REVIEWABLE as readonly string[]).includes(o.status),
      editReview: perspective === 'buyer' && canEditReview(review, settings.reviewEditWindowHours),
      confirmReceived: perspective === 'buyer' && (CONFIRMABLE as readonly string[]).includes(o.status),
      requestRefund: perspective === 'buyer' && refundable && !allRefunded && !!end && Date.now() <= end.getTime(),
      refundWindowEndsAt: refundable ? iso(end) : null,
      sellerAction: perspective === 'seller' ? nextSellerAction(o.status) : null,
    },
  };
}

export const ordersService = {
  async listMine(userId: string, limit: number, cursor: string | undefined) {
    const { rows, nextCursor } = await repo.listForBuyer(userId, limit, cursor);
    return { items: rows.map((o) => toSummary(o)), nextCursor };
  },

  /** One order for its buyer (account or link). */
  async getForBuyer(access: BuyerAccess, id: string) {
    const o = await repo.get(id);
    if (!o) throw notFound('Order not found');
    buyerRole(owner(o), access);
    return detail(o, 'buyer');
  },

  /** A guest opens the link they were given: every order of that purchase. */
  async track(access: BuyerAccess, checkoutId: string) {
    const orders = await repo.ofCheckout(checkoutId);
    if (!orders.length) throw notFound('Order not found');
    const first = orders[0]!;
    buyerRole(owner(first), access);
    return Promise.all(orders.map((o) => detail(o, 'buyer')));
  },

  async confirmReceived(access: BuyerAccess, id: string) {
    const o = await repo.get(id);
    if (!o) throw notFound('Order not found');
    const role = buyerRole(owner(o), access);
    const done = await repo.complete(o.id, access.auth?.userId ?? null, role, 'The buyer confirmed receipt');
    if (!done) throw conflict('This order cannot be confirmed right now.');
    return detail((await repo.get(o.id))!, 'buyer');
  },

  async listForSeller(businessId: string, opts: Parameters<typeof repo.listForSeller>[1]) {
    const [{ rows, nextCursor }, counts, fulfilmentCounts] = await Promise.all([repo.listForSeller(businessId, opts), repo.sellerCounts(businessId), repo.fulfilmentCounts(businessId)]);
    return { items: rows.map((o) => toSummary(o, true)), nextCursor, counts, fulfilmentCounts };
  },

  async getForSeller(businessId: string, id: string) {
    const o = await repo.get(id);
    if (!o || o.business_id !== businessId || o.status === 'pending_payment') throw notFound('Order not found');
    return detail(o, 'seller');
  },

  async sellerStep(businessId: string, actorId: string, id: string, action: SellerAction, trackingNote: string | undefined) {
    const o = await repo.get(id);
    if (!o || o.business_id !== businessId || o.status === 'pending_payment') throw notFound('Order not found');
    if (o.open_refunds > 0 && action !== 'process') throw unprocessable('REFUND_OPEN', 'Settle the open refund request before moving this order on.');
    const ok = await repo.advance(id, businessId, action, actorId, trackingNote ?? null);
    if (!ok) throw conflict('This order is not at the right step for that. Please reload.');
    return detail((await repo.get(id))!, 'seller');
  },

  async lookupForAdmin(number: string) {
    const o = await repo.getByNumber(number);
    if (!o) throw notFound('No order with that number');
    return detail(o, 'admin');
  },

};
