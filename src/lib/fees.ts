import type { Kobo } from './money.js';

export type FeeMode = 'absorb' | 'pass';

/**
 * Platform fee of one seller's order (PRD 5.7): fee = subtotal * pct + flat. `bps` is basis points (500 = 5.00 %).
 * Integer kobo only. Rounds half up to the kobo.
 */
export function platformFeeKobo(subtotalKobo: Kobo, feePercentBps: number, feeFlatKobo: Kobo): Kobo {
  if (![subtotalKobo, feePercentBps, feeFlatKobo].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new RangeError('fee inputs must be non-negative integers');
  return Math.floor((subtotalKobo * feePercentBps + 5000) / 10_000) + feeFlatKobo;
}

export interface OrderTotals {
  subtotalKobo: Kobo;
  feeMode: FeeMode;
  platformFeeKobo: Kobo;
  /** What the buyer pays on top of the goods. Zero when the seller absorbs the fee. */
  serviceFeeKobo: Kobo;
  totalKobo: Kobo;
  /** What the seller keeps: goods, plus the service fee the buyer paid, minus the platform fee. */
  sellerNetKobo: Kobo;
}

/**
 * Absorb: the buyer pays the goods only and the fee comes out of the seller's share.
 * Pass: the fee shows as a service fee line and the buyer pays it, so the seller keeps the full subtotal.
 */
export function orderTotals(subtotalKobo: Kobo, feeMode: FeeMode, feePercentBps: number, feeFlatKobo: Kobo): OrderTotals {
  const fee = platformFeeKobo(subtotalKobo, feePercentBps, feeFlatKobo);
  const serviceFeeKobo = feeMode === 'pass' ? fee : 0;
  return {
    subtotalKobo,
    feeMode,
    platformFeeKobo: fee,
    serviceFeeKobo,
    totalKobo: subtotalKobo + serviceFeeKobo,
    sellerNetKobo: subtotalKobo + serviceFeeKobo - fee,
  };
}
