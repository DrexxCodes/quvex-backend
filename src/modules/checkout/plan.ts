import { orderTotals } from '../../lib/fees.js';
import type { FeeMode } from '../../lib/fees.js';
import type { QuoteLine } from '../cart/types.js';
import type { PlannedOrder } from './types.js';

export type Plan = { ok: true; orders: PlannedOrder[]; subtotalKobo: number; serviceFeeKobo: number; totalKobo: number } | { ok: false };

/**
 * Turns priced lines into one order per seller, with each order's fee rule snapshotted (PRD 5.6, 5.7).
 * Refuses (ok: false) when any line has an issue or the cart is empty: checkout only ever charges for lines that can be bought as they are.
 */
export function planCheckout(
  lines: readonly QuoteLine[],
  feeModeOf: (businessId: string) => FeeMode,
  fees: { feePercentBps: number; feeFlatKobo: number },
): Plan {
  if (!lines.length || lines.some((l) => l.issues.length > 0)) return { ok: false };

  const bySeller = new Map<string, QuoteLine[]>();
  for (const l of lines) bySeller.set(l.seller.businessId, [...(bySeller.get(l.seller.businessId) ?? []), l]);

  const orders: PlannedOrder[] = [...bySeller.entries()].map(([businessId, group]) => {
    const subtotal = group.reduce((sum, l) => sum + l.lineTotalKobo, 0);
    const mode = feeModeOf(businessId);
    const t = orderTotals(subtotal, mode, fees.feePercentBps, fees.feeFlatKobo);
    return {
      businessId,
      feeMode: mode,
      subtotalKobo: subtotal,
      platformFeeKobo: t.platformFeeKobo,
      serviceFeeKobo: t.serviceFeeKobo,
      totalKobo: t.totalKobo,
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
    totalKobo: orders.reduce((n, o) => n + o.totalKobo, 0),
  };
}
