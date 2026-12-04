import type { Kobo } from './money.js';

/**
 * Variation pricing rule (PRD 5.4): unit_price = base_price + sum(price_adjustment of each selected value).
 * Example: base 5,000 naira, size XL adds 1,000, the buyer pays 6,000. Everything is integer kobo.
 * Stage 5 calls this at checkout and snapshots the result on the order item.
 */
export function unitPriceKobo(baseKobo: Kobo, adjustmentsKobo: readonly Kobo[]): Kobo {
  const all = [baseKobo, ...adjustmentsKobo];
  if (!all.every((n) => Number.isSafeInteger(n) && n >= 0)) throw new RangeError('prices must be non-negative integer kobo');
  return all.reduce((sum, n) => sum + n, 0);
}

export interface PricedGroup {
  required: boolean;
  values: ReadonlyArray<{ priceAdjustmentKobo: Kobo }>;
}

/**
 * Lowest and highest price a buyer can pay. A required group always adds its cheapest value to the lowest price;
 * an optional group can be skipped, so it adds nothing to it. The highest price takes the dearest value of every group.
 */
export function priceRangeKobo(baseKobo: Kobo, groups: readonly PricedGroup[]): { min: Kobo; max: Kobo } {
  const min = [];
  const max = [];
  for (const g of groups) {
    const adjustments = g.values.map((v) => v.priceAdjustmentKobo);
    if (!adjustments.length) continue;
    min.push(g.required ? Math.min(...adjustments) : 0);
    max.push(Math.max(...adjustments));
  }
  return { min: unitPriceKobo(baseKobo, min), max: unitPriceKobo(baseKobo, max) };
}
