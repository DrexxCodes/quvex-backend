import { describe, expect, it } from 'vitest';
import { signToken, verifyToken } from '../src/lib/crypto.js';
import { orderTotals, platformFeeKobo } from '../src/lib/fees.js';
import { decodeKeyset, encodeKeyset } from '../src/lib/keyset.js';
import { buildQuote, lineKey, mergeLines } from '../src/modules/cart/pricing.js';
import { calculateRefund, refundWindowEnd } from '../src/modules/refunds/math.js';
import { canEscalate } from '../src/modules/refunds/service.js';
import { CONFIRMABLE, nextSellerAction, SELLER_TRANSITIONS } from '../src/modules/orders/status.js';
import { eventIdOf, signBody, verifySignature } from '../src/modules/webhooks/signature.js';

const PASS = 'a-very-long-passphrase-for-tests-1234567890';

describe('fees', () => {
  it('computes percent in bps plus flat, in whole kobo', () => {
    expect(platformFeeKobo(100_000, 500, 0)).toBe(5_000);
    expect(platformFeeKobo(100_000, 500, 10_000)).toBe(15_000);
    expect(platformFeeKobo(10_001, 500, 0)).toBe(500); // 500.05 rounds down
    expect(platformFeeKobo(10_010, 500, 0)).toBe(501); // 500.5 rounds half up
  });
  it('rejects fractions and negatives', () => {
    expect(() => platformFeeKobo(1.5, 500, 0)).toThrow(RangeError);
    expect(() => platformFeeKobo(100, -1, 0)).toThrow(RangeError);
  });
  it('absorb: buyer pays goods only. pass: buyer pays the fee on top and the seller keeps the subtotal', () => {
    const a = orderTotals(100_000, 'absorb', 500, 0);
    expect(a).toMatchObject({ serviceFeeKobo: 0, totalKobo: 100_000, sellerNetKobo: 95_000 });
    const p = orderTotals(100_000, 'pass', 500, 0);
    expect(p).toMatchObject({ serviceFeeKobo: 5_000, totalKobo: 105_000, sellerNetKobo: 100_000 });
  });
});

describe('order link tokens', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('verify for the same scope and id only', () => {
    const t = signToken('order-access', id, PASS);
    expect(verifyToken('order-access', id, t, PASS)).toBe(true);
    expect(verifyToken('order-access', '22222222-2222-4222-8222-222222222222', t, PASS)).toBe(false);
    expect(verifyToken('other', id, t, PASS)).toBe(false);
    expect(verifyToken('order-access', id, t, `${PASS}x`)).toBe(false);
    expect(verifyToken('order-access', id, `${t}x`, PASS)).toBe(false);
  });
});

describe('keyset cursor', () => {
  it('round trips and rejects anything we did not make', () => {
    const k = { t: '2026-12-01 10:00:00.123456+00', id: '11111111-1111-4111-8111-111111111111' };
    expect(decodeKeyset(encodeKeyset(k))).toEqual(k);
    expect(() => decodeKeyset('nonsense')).toThrow();
    expect(() => decodeKeyset(Buffer.from(JSON.stringify({ t: "x'; drop table", id: k.id })).toString('base64url'))).toThrow();
  });
});

describe('cart lines', () => {
  it('merges the same product and options, whatever order the options come in', () => {
    const a = '11111111-1111-4111-8111-111111111111';
    const v1 = '22222222-2222-4222-8222-222222222222';
    const v2 = '33333333-3333-4333-8333-333333333333';
    expect(lineKey(a, [v1, v2])).toBe(lineKey(a, [v2, v1]));
    const merged = mergeLines([{ productId: a, quantity: 2, valueIds: [v1, v2] }, { productId: a, quantity: 3, valueIds: [v2, v1] }]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.quantity).toBe(5);
  });
  it('caps a merged line at 99', () => {
    const a = '11111111-1111-4111-8111-111111111111';
    expect(mergeLines([{ productId: a, quantity: 80, valueIds: [] }, { productId: a, quantity: 80, valueIds: [] }])[0]!.quantity).toBe(99);
  });
  it('an empty quote is not payable', () => {
    expect(buildQuote([], () => 'absorb', { feePercentBps: 500, feeFlatKobo: 0 }).payable).toBe(false);
  });
});

describe('refund math', () => {
  const items = [
    { id: 'a', quantity: 2, unitPriceKobo: 30_000, claimedQuantity: 0 },
    { id: 'b', quantity: 1, unitPriceKobo: 40_000, claimedQuantity: 0 },
  ];
  const order = { subtotalKobo: 100_000, serviceFeeKobo: 0, serviceFeeClaimedKobo: 0 };
  it('refunds the chosen units at their price', () => {
    expect(calculateRefund(order, items, [{ orderItemId: 'a', quantity: 1 }])).toEqual({ ok: true, amountKobo: 30_000, completesOrder: false });
  });
  it('refuses more units than are left, unknown items, duplicates and empty picks', () => {
    expect(calculateRefund(order, items, [{ orderItemId: 'a', quantity: 3 }]).ok).toBe(false);
    expect(calculateRefund(order, items, [{ orderItemId: 'zzz', quantity: 1 }]).ok).toBe(false);
    expect(calculateRefund(order, items, [{ orderItemId: 'a', quantity: 1 }, { orderItemId: 'a', quantity: 1 }]).ok).toBe(false);
    expect(calculateRefund(order, items, []).ok).toBe(false);
  });
  it('units held by an open request cannot be claimed twice', () => {
    expect(calculateRefund(order, [{ ...items[0]!, claimedQuantity: 2 }, items[1]!], [{ orderItemId: 'a', quantity: 1 }]).ok).toBe(false);
  });
  it('splits the service fee in proportion and returns every last kobo on the final refund', () => {
    const fee = { subtotalKobo: 100_000, serviceFeeKobo: 5_001, serviceFeeClaimedKobo: 0 };
    const first = calculateRefund(fee, items, [{ orderItemId: 'a', quantity: 1 }]);
    expect(first).toMatchObject({ ok: true, completesOrder: false });
    const partFee = first.ok ? first.amountKobo - 30_000 : 0;
    expect(partFee).toBe(Math.floor((5_001 * 30_000) / 100_000));
    const rest = calculateRefund(
      { ...fee, serviceFeeClaimedKobo: partFee },
      [{ ...items[0]!, claimedQuantity: 1 }, items[1]!],
      [{ orderItemId: 'a', quantity: 1 }, { orderItemId: 'b', quantity: 1 }],
    );
    expect(rest).toMatchObject({ ok: true, completesOrder: true });
    if (first.ok && rest.ok) expect(first.amountKobo + rest.amountKobo).toBe(100_000 + 5_001);
  });
  it('window counts from delivery, else from payment', () => {
    const paid = new Date('2026-12-01T00:00:00Z');
    const delivered = new Date('2026-12-03T00:00:00Z');
    expect(refundWindowEnd({ paidAt: paid, deliveredAt: null }, 7)!.toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(refundWindowEnd({ paidAt: paid, deliveredAt: delivered }, 7)!.toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(refundWindowEnd({ paidAt: null, deliveredAt: null }, 7)).toBeNull();
  });
  it('escalation: after a seller rejection, or after the seller stayed silent too long', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    const old = new Date('2026-12-01T00:00:00Z');
    const fresh = new Date('2026-12-09T00:00:00Z');
    expect(canEscalate({ status: 'rejected', decided_role: 'seller', created_at: fresh }, 3, now)).toBe(true);
    expect(canEscalate({ status: 'rejected', decided_role: 'admin', created_at: fresh }, 3, now)).toBe(false);
    expect(canEscalate({ status: 'requested', decided_role: null, created_at: old }, 3, now)).toBe(true);
    expect(canEscalate({ status: 'requested', decided_role: null, created_at: fresh }, 3, now)).toBe(false);
    expect(canEscalate({ status: 'processing', decided_role: 'seller', created_at: old }, 3, now)).toBe(false);
  });
});

describe('order status steps', () => {
  it('goes one step at a time', () => {
    expect(nextSellerAction('paid')).toBe('process');
    expect(nextSellerAction('processing')).toBe('ship');
    expect(nextSellerAction('shipped')).toBe('deliver');
    for (const s of ['delivered', 'completed', 'cancelled', 'refunded', 'pending_payment'] as const) expect(nextSellerAction(s)).toBeNull();
    expect(SELLER_TRANSITIONS.ship.from).toBe('processing');
  });
  it('the buyer can confirm once it has left the seller', () => {
    expect(CONFIRMABLE).toEqual(['shipped', 'delivered']);
  });
});

describe('webhook signature', () => {
  const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'ord_x' } }));
  it('accepts the right HMAC SHA512 and rejects everything else', () => {
    const sig = signBody(body, 'sk_test_key');
    expect(verifySignature(body, sig, 'sk_test_key')).toBe(true);
    expect(verifySignature(body, sig, 'other_key')).toBe(false);
    expect(verifySignature(Buffer.from('{}'), sig, 'sk_test_key')).toBe(false);
    expect(verifySignature(body, undefined, 'sk_test_key')).toBe(false);
    expect(verifySignature(body, 'zz', 'sk_test_key')).toBe(false);
    expect(verifySignature(body, sig.slice(0, 20), 'sk_test_key')).toBe(false);
  });
  it('a retry with the identical body has the same event id', () => {
    expect(eventIdOf(body)).toBe(eventIdOf(Buffer.from(body)));
    expect(eventIdOf(body)).toHaveLength(64);
  });
});
