import { orderTotals } from '../../lib/fees.js';
import type { FeeMode } from '../../lib/fees.js';
import type { QuoteLine } from '../cart/types.js';
import type { Fulfilment, PlannedOrder } from './types.js';

export type Plan =
  | { ok: true; orders: PlannedOrder[]; subtotalKobo: number; serviceFeeKobo: number; shippingFeeKobo: number; totalKobo: number }
  | { ok: false; reason?: 'no_pickup' | 'several_sellers' };

/** How the buyer gets the goods and what that costs. Defaults keep the old behaviour: delivery with no fee. */
export interface FulfilmentPlan {
  fulfilment: Fulfilment;
  shippingFeeKobo: number;
  pickupAddressOf: (businessId: string) => string | null;
  /** Quvex has no central warehouse: one checkout may only hold one seller's items. */
  singleSeller: boolean;
}
const DEFAULT_FULFILMENT: FulfilmentPlan = { fulfilment: 'delivery', shippingFeeKobo: 0, pickupAddressOf: () => null, singleSeller: false };

/**
 * Turns priced lines into one order per seller, with each order's fee rule snapshotted (PRD 5.6, 5.7).
 * Refuses (ok: false) when any line has an issue or the cart is empty: checkout only ever charges for lines that can be bought as they are.
 */
export function planCheckout(
  lines: readonly QuoteLine[],
  feeModeOf: (businessId: string) => FeeMode,
  fees: { feePercentBps: number; feeFlatKobo: number },
  how: FulfilmentPlan = DEFAULT_FULFILMENT,
): Plan {
  if (!lines.length || lines.some((l) => l.issues.length > 0)) return { ok: false };

  const bySeller = new Map<string, QuoteLine[]>();
  for (const l of lines) bySeller.set(l.seller.businessId, [...(bySeller.get(l.seller.businessId) ?? []), l]);
  if (how.singleSeller && bySeller.size > 1) return { ok: false, reason: 'several_sellers' };
  if (how.fulfilment === 'pickup' && [...bySeller.keys()].some((id) => !how.pickupAddressOf(id))) return { ok: false, reason: 'no_pickup' };

  const orders: PlannedOrder[] = [...bySeller.entries()].map(([businessId, group]) => {
    const subtotal = group.reduce((sum, l) => sum + l.lineTotalKobo, 0);
    const mode = feeModeOf(businessId);
    const t = orderTotals(subtotal, mode, fees.feePercentBps, fees.feeFlatKobo);
    // the shipping fee is the seller's and the platform fee is worked out on the goods only, so it sits outside orderTotals
    const shipping = how.fulfilment === 'delivery' ? how.shippingFeeKobo : 0;
    return {
      businessId,
      feeMode: mode,
      fulfilment: how.fulfilment,
      pickupAddress: how.fulfilment === 'pickup' ? how.pickupAddressOf(businessId) : null,
      shippingFeeKobo: shipping,
      subtotalKobo: subtotal,
      platformFeeKobo: t.platformFeeKobo,
      serviceFeeKobo: t.serviceFeeKobo,
      totalKobo: t.totalKobo + shipping,
      items: group.map((l) => ({
        productId: l.productId, title: l.title, coverUrl: l.coverUrl, sku: l.sku, quantity: l.quantity,
        basePriceKobo: l.basePriceKobo, unitPriceKobo: l.unitPriceKobo, lineTotalKobo: l.lineTotalKobo, selections: l.selections,
      })),
    };
  });

  return {
    ok: true,
    orders,
    subtotalKobo: orders.reduce((n, o) => n + o.subtotalKobo, 0),
    serviceFeeKobo: orders.reduce((n, o) => n + o.serviceFeeKobo, 0),
    shippingFeeKobo: orders.reduce((n, o) => n + o.shippingFeeKobo, 0),
    totalKobo: orders.reduce((n, o) => n + o.totalKobo, 0),
  };
}
