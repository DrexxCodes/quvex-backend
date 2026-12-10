import type { Kobo } from './money.js';

export interface FeeTier {
  minKobo: Kobo;
  /** null = no upper limit */
  maxKobo: Kobo | null;
  feeKobo: Kobo;
}

/**
 * The payout (transfer) fee for a withdrawal of `amountKobo` (PRD 5.8.3). A flat override, when set, replaces the table.
 * Otherwise the tier whose range holds the amount. An amount no tier covers is a configuration error, not a free withdrawal.
 */
export function payoutFeeKobo(amountKobo: Kobo, tiers: readonly FeeTier[], flatOverrideKobo: Kobo | null): Kobo {
  if (!Number.isSafeInteger(amountKobo) || amountKobo < 0) throw new RangeError('amount must be a non-negative integer');
  if (flatOverrideKobo !== null) return flatOverrideKobo;
  const tier = tiers.find((t) => amountKobo >= t.minKobo && (t.maxKobo === null || amountKobo <= t.maxKobo));
  if (!tier) throw new RangeError('No payout fee tier covers this amount');
  return tier.feeKobo;
}

/** A fee table must start at 0, have no gaps or overlaps, and end with an open tier. Returns a message, or null when it is fine. */
export function checkTiers(tiers: readonly FeeTier[]): string | null {
  if (!tiers.length) return 'Add at least one tier.';
  const sorted = [...tiers].sort((a, b) => a.minKobo - b.minKobo);
  if (sorted[0]!.minKobo !== 0) return 'The first tier must start at ₦0.';
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i]!;
    if (t.maxKobo !== null && t.maxKobo < t.minKobo) return 'A tier ends before it starts.';
    const next = sorted[i + 1];
    if (next) {
      if (t.maxKobo === null) return 'Only the last tier can have no upper limit.';
      if (next.minKobo !== t.maxKobo + 1) return t.maxKobo + 1 > next.minKobo ? 'Two tiers overlap.' : 'There is a gap between two tiers.';
    } else if (t.maxKobo !== null) return 'The last tier must have no upper limit.';
  }
  return null;
}
