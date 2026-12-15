import { describe, expect, it } from 'vitest';
import type { QuoteLine } from '../src/modules/cart/types.js';
import { planCheckout } from '../src/modules/checkout/plan.js';
import { calculateRefund } from '../src/modules/refunds/math.js';

const line = (businessId: string, unit: number, quantity = 1): QuoteLine => ({
  key: `${businessId}-${unit}`, productId: `p-${businessId}`, title: 'Thing', coverUrl: null, sku: null, quantity, basePriceKobo: unit, unitPriceKobo: unit, lineTotalKobo: unit * quantity,
  selections: [], seller: { businessId, username: businessId, storeName: businessId, logoUrl: null }, maxQuantity: null, issues: [],
});
const fees = { feePercentBps: 500, feeFlatKobo: 0 };
const pass = () => 'pass' as const;
const how = (over: Partial<Parameters<typeof planCheckout>[3] & object> = {}) => ({ fulfilment: 'delivery' as const, shippingFeeKobo: 150_000, pickupAddressOf: () => '12 Market Road, Awka', singleSeller: true, ...over });

describe('checkout with delivery or pickup', () => {
  it('delivery adds the flat shipping fee on top of goods and service fee; the platform fee stays on the goods', () => {
    const p = planCheckout([line('a', 2_000_000)], pass, fees, how());
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.orders[0]).toMatchObject({ fulfilment: 'delivery', shippingFeeKobo: 150_000, subtotalKobo: 2_000_000, serviceFeeKobo: 100_000, platformFeeKobo: 100_000, totalKobo: 2_250_000, pickupAddress: null });
    expect(p.totalKobo).toBe(2_250_000);
  });
  it('pickup is free and keeps the seller address as a snapshot', () => {
    const p = planCheckout([line('a', 2_000_000)], pass, fees, how({ fulfilment: 'pickup' }));
    expect(p.ok && p.orders[0]).toMatchObject({ fulfilment: 'pickup', shippingFeeKobo: 0, totalKobo: 2_100_000, pickupAddress: '12 Market Road, Awka' });
  });
  it('pickup is refused when the seller has no address', () => {
    expect(planCheckout([line('a', 1_000_00)], pass, fees, how({ fulfilment: 'pickup', pickupAddressOf: () => null }))).toEqual({ ok: false, reason: 'no_pickup' });
  });
  it('a checkout may only hold one seller', () => {
    expect(planCheckout([line('a', 100_000), line('b', 100_000)], pass, fees, how())).toEqual({ ok: false, reason: 'several_sellers' });
    expect(planCheckout([line('a', 100_000), line('b', 100_000)], pass, fees, how({ singleSeller: false })).ok).toBe(true);
  });
});

describe('refund of shipping', () => {
  const order = { subtotalKobo: 2_000_000, serviceFeeKobo: 100_000, serviceFeeClaimedKobo: 0, shippingFeeKobo: 150_000 };
  const items = [{ id: 'i1', quantity: 2, unitPriceKobo: 1_000_000, claimedQuantity: 0 }];
  it('a partial refund does not return shipping', () => {
    expect(calculateRefund(order, items, [{ orderItemId: 'i1', quantity: 1 }])).toMatchObject({ ok: true, amountKobo: 1_050_000, completesOrder: false });
  });
  it('the refund that covers the whole order returns shipping too', () => {
    expect(calculateRefund(order, items, [{ orderItemId: 'i1', quantity: 2 }])).toMatchObject({ ok: true, amountKobo: 2_250_000, completesOrder: true });
  });
});
