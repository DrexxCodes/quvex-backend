import { describe, expect, it } from 'vitest';
import { hashSecret, normalizeAnswer, verifySecret } from '../src/lib/hash.js';
import { isRealDay, lagosDay, monthRange } from '../src/lib/lagos.js';
import { checkTiers, payoutFeeKobo } from '../src/lib/payout-fee.js';
import { readPayload, signPayload } from '../src/lib/signed.js';
import { dayState, withdrawBlock } from '../src/modules/wallet/rules.js';

const tiers = [
  { minKobo: 0, maxKobo: 500_000, feeKobo: 1_000 },
  { minKobo: 500_001, maxKobo: 5_000_000, feeKobo: 2_500 },
  { minKobo: 5_000_001, maxKobo: null, feeKobo: 5_000 },
];

describe('payout fee', () => {
  it('picks the tier at each boundary', () => {
    expect(payoutFeeKobo(0, tiers, null)).toBe(1_000);
    expect(payoutFeeKobo(500_000, tiers, null)).toBe(1_000);
    expect(payoutFeeKobo(500_001, tiers, null)).toBe(2_500);
    expect(payoutFeeKobo(9_999_999_999, tiers, null)).toBe(5_000);
  });
  it('flat override wins; bad amounts and uncovered gaps throw', () => {
    expect(payoutFeeKobo(10, tiers, 700)).toBe(700);
    expect(() => payoutFeeKobo(-1, tiers, null)).toThrow();
    expect(() => payoutFeeKobo(1.5, tiers, null)).toThrow();
    expect(() => payoutFeeKobo(10, [], null)).toThrow();
  });
  it('validates tables', () => {
    expect(checkTiers(tiers)).toBeNull();
    expect(checkTiers([])).toMatch(/at least one/);
    expect(checkTiers([{ minKobo: 1, maxKobo: null, feeKobo: 1 }])).toMatch(/start at/);
    expect(checkTiers([{ minKobo: 0, maxKobo: 10, feeKobo: 1 }, { minKobo: 12, maxKobo: null, feeKobo: 1 }])).toMatch(/gap/);
    expect(checkTiers([{ minKobo: 0, maxKobo: 10, feeKobo: 1 }, { minKobo: 5, maxKobo: null, feeKobo: 1 }])).toMatch(/overlap/);
    expect(checkTiers([{ minKobo: 0, maxKobo: 10, feeKobo: 1 }])).toMatch(/no upper limit/);
    expect(checkTiers([{ minKobo: 0, maxKobo: null, feeKobo: 1 }, { minKobo: 5, maxKobo: null, feeKobo: 1 }])).toMatch(/last tier/);
  });
});

describe('hashing and tokens', () => {
  it('verifies the right secret only, with a pepper', async () => {
    const h = await hashSecret('483920', 'pepper-pepper-pepper');
    expect(await verifySecret('483920', h, 'pepper-pepper-pepper')).toBe(true);
    expect(await verifySecret('483921', h, 'pepper-pepper-pepper')).toBe(false);
    expect(await verifySecret('483920', h, 'other-pepper-other')).toBe(false);
    expect(await hashSecret('483920', 'pepper-pepper-pepper')).not.toBe(h); // salted
  });
  it('normalises answers', () => expect(normalizeAnswer('  Lagos   CITY ')).toBe('lagos city'));
  it('signed payloads expire, are scoped and tamper-proof', () => {
    const t = signPayload('pin', { a: 'x', n: 5 }, 60, 'secret-secret-secret', 1_000);
    expect(readPayload('pin', t, 'secret-secret-secret', 2_000)).toMatchObject({ a: 'x', n: 5 });
    expect(readPayload('pin', t, 'secret-secret-secret', 1_000 + 61_000)).toBeNull();
    expect(readPayload('other', t, 'secret-secret-secret', 2_000)).toBeNull();
    expect(readPayload('pin', t, 'wrong-wrong-wrong-w', 2_000)).toBeNull();
    expect(readPayload('pin', `${t}x`, 'secret-secret-secret', 2_000)).toBeNull();
    expect(readPayload('pin', 'garbage', 'secret-secret-secret', 2_000)).toBeNull();
  });
});

describe('lagos days', () => {
  it('uses Lagos time, not UTC', () => {
    expect(lagosDay(new Date('2026-03-01T23:30:00Z'))).toBe('2026-03-02');
    expect(lagosDay(new Date('2026-03-01T22:30:00Z'))).toBe('2026-03-01');
  });
  it('rejects impossible days and builds month ranges', () => {
    expect(isRealDay('2026-02-29')).toBe(false);
    expect(isRealDay('2028-02-29')).toBe(true);
    expect(monthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthRange('2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});

describe('day state and withdraw rules', () => {
  const z = { withdrawableKobo: 0, pendingKobo: 0, heldKobo: 0, withdrawnKobo: 0 };
  it('derives the five states', () => {
    expect(dayState({ ...z, withdrawableKobo: 5 }, false)).toBe('withdrawable');
    expect(dayState({ ...z, pendingKobo: 5 }, false)).toBe('pending');
    expect(dayState({ ...z, heldKobo: 5 }, false)).toBe('pending');
    expect(dayState({ ...z, withdrawableKobo: 5, pendingKobo: 5 }, false)).toBe('partial');
    expect(dayState({ ...z, withdrawnKobo: 5 }, false)).toBe('withdrawn');
    expect(dayState({ ...z, withdrawableKobo: 5 }, true)).toBe('frozen');
    expect(dayState(z, false)).toBeNull();
  });
  const ok = { businessStatus: 'active' as const, pinSet: true, pinLockedUntil: null, owing: false, freeze: null };
  it('applies rules in order', () => {
    expect(withdrawBlock({ ...ok, amountKobo: 100_000, minKobo: 10_000 })).toBeNull();
    expect(withdrawBlock({ ...ok, businessStatus: 'suspended' })?.code).toBe('business_status');
    expect(withdrawBlock({ ...ok, futureDay: true })?.code).toBe('future_day');
    expect(withdrawBlock({ ...ok, freeze: { reason: 'audit' } })?.code).toBe('payout_frozen');
    expect(withdrawBlock({ ...ok, pinSet: false })?.code).toBe('pin_not_set');
    expect(withdrawBlock({ ...ok, pinLockedUntil: 'x' })?.code).toBe('pin_locked');
    expect(withdrawBlock({ ...ok, owing: true })?.code).toBe('balance_negative');
    expect(withdrawBlock({ ...ok, amountKobo: 0 })?.code).toBe('nothing_to_withdraw');
    expect(withdrawBlock({ ...ok, amountKobo: 5, minKobo: 10 })?.code).toBe('below_minimum');
  });
});
