import type { Kobo } from '../../lib/money.js';

export interface RefundableItem {
  id: string;
  quantity: number;
  unitPriceKobo: Kobo;
  /** Units already refunded, or held by an open request (requested, escalated, processing, refunded). */
  claimedQuantity: number;
}

export interface RefundSelection {
  orderItemId: string;
  quantity: number;
}

export type RefundCalc = { ok: true; amountKobo: Kobo; completesOrder: boolean } | { ok: false; message: string };

/**
 * What a refund of these items is worth, in integer kobo.
 *  - goods: unit price x quantity of each chosen item
 *  - the service fee the buyer paid (zero when the seller absorbs the platform fee) is refunded in proportion, and the
 *    refund that finally covers every unit of the order also returns whatever part of it is left, so rounding never strands a kobo.
 * A selection may not ask for more units than are still unclaimed, nor name an item twice.
 */
export function calculateRefund(
  /** `serviceFeeClaimedKobo`: the part of the service fee already inside refunds that are open or paid (their amount minus the goods they cover). */
  order: { subtotalKobo: Kobo; serviceFeeKobo: Kobo; serviceFeeClaimedKobo: Kobo; /** Flat shipping fee that was charged (0 for pickup). Returned only by the refund that covers the whole order. */ shippingFeeKobo?: Kobo },
  items: readonly RefundableItem[],
  selection: readonly RefundSelection[],
): RefundCalc {
  if (!selection.length) return { ok: false, message: 'Choose at least one item to refund' };
  const byId = new Map(items.map((i) => [i.id, i]));
  const seen = new Set<string>();
  let goods = 0;
  const remaining = new Map(items.map((i) => [i.id, i.quantity - i.claimedQuantity]));

  for (const s of selection) {
    const item = byId.get(s.orderItemId);
    if (!item) return { ok: false, message: 'That item is not part of this order' };
    if (seen.has(s.orderItemId)) return { ok: false, message: 'Each item can only be listed once' };
    seen.add(s.orderItemId);
    if (!Number.isInteger(s.quantity) || s.quantity < 1) return { ok: false, message: 'Quantity must be at least 1' };
    const left = remaining.get(s.orderItemId)!;
    if (s.quantity > left) {
      return { ok: false, message: left === 0 ? 'An item you chose has already been refunded or has a refund open' : 'You asked to refund more units than are left on this item' };
    }
    goods += item.unitPriceKobo * s.quantity;
    remaining.set(s.orderItemId, left - s.quantity);
  }

  const completesOrder = [...remaining.values()].every((n) => n === 0);
  let fee = 0;
  if (order.serviceFeeKobo > 0 && order.subtotalKobo > 0) {
    const left = order.serviceFeeKobo - order.serviceFeeClaimedKobo;
    fee = completesOrder ? left : Math.floor((order.serviceFeeKobo * goods) / order.subtotalKobo);
    fee = Math.max(0, Math.min(fee, left));
  }
  const shipping = completesOrder ? (order.shippingFeeKobo ?? 0) : 0;
  const amountKobo = goods + fee + shipping;
  if (amountKobo <= 0) return { ok: false, message: 'Nothing to refund' };
  return { ok: true, amountKobo, completesOrder };
}

/** Order statuses where goods may be refunded. A pending, cancelled or fully refunded order has nothing left to refund. */
export const REFUNDABLE_STATUSES = ['paid', 'processing', 'shipped', 'delivered', 'completed'] as const;

/** Moment the refund window closes: the window counts from delivery when there is one, otherwise from payment. */
export function refundWindowEnd(order: { paidAt: Date | null; deliveredAt: Date | null }, windowDays: number): Date | null {
  const from = order.deliveredAt ?? order.paidAt;
  if (!from) return null;
  return new Date(from.getTime() + windowDays * 86_400_000);
}
