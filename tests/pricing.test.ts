import { describe, expect, it } from 'vitest';
import { priceRangeKobo, unitPriceKobo } from '../src/lib/pricing.js';

const naira = (n: number) => n * 100;

describe('variation pricing: unit_price = base_price + sum(price_adjustment)', () => {
  it('matches the PRD example: base 5,000 plus size XL 1,000 is 6,000', () => {
    expect(unitPriceKobo(naira(5000), [naira(1000)])).toBe(naira(6000));
  });

  it('adds every chosen value, and nothing for a skipped optional group', () => {
    expect(unitPriceKobo(naira(5000), [naira(1000), naira(2500)])).toBe(naira(8500));
    expect(unitPriceKobo(naira(5000), [])).toBe(naira(5000));
    expect(unitPriceKobo(naira(5000), [0, 0])).toBe(naira(5000));
  });

  it('stays exact in kobo (no float drift)', () => {
    expect(unitPriceKobo(199_999, [10, 20])).toBe(200_029);
    const adj = Array.from({ length: 30 }, () => 10);
    expect(unitPriceKobo(0, adj)).toBe(300);
  });

  it('refuses floats and negatives', () => {
    expect(() => unitPriceKobo(100.5, [])).toThrow(RangeError);
    expect(() => unitPriceKobo(100, [1.5])).toThrow(RangeError);
    expect(() => unitPriceKobo(100, [-1])).toThrow(RangeError);
    expect(() => unitPriceKobo(Number.NaN, [])).toThrow(RangeError);
  });
});

describe('price range shown to buyers', () => {
  const size = { required: true, values: [{ priceAdjustmentKobo: 0 }, { priceAdjustmentKobo: naira(500) }, { priceAdjustmentKobo: naira(1000) }] };
  const gift = { required: false, values: [{ priceAdjustmentKobo: naira(300) }] };

  it('without variations the range is the base price', () => {
    expect(priceRangeKobo(naira(5000), [])).toEqual({ min: naira(5000), max: naira(5000) });
  });

  it('a required group adds its cheapest value to the lowest price and its dearest to the highest', () => {
    expect(priceRangeKobo(naira(5000), [size])).toEqual({ min: naira(5000), max: naira(6000) });
    const allPaid = { required: true, values: [{ priceAdjustmentKobo: naira(200) }, { priceAdjustmentKobo: naira(400) }] };
    expect(priceRangeKobo(naira(5000), [allPaid])).toEqual({ min: naira(5200), max: naira(5400) });
  });

  it('an optional group can be skipped, so it only lifts the highest price', () => {
    expect(priceRangeKobo(naira(5000), [size, gift])).toEqual({ min: naira(5000), max: naira(6300) });
  });

  it('ignores a group with no values', () => {
    expect(priceRangeKobo(naira(5000), [{ required: true, values: [] }])).toEqual({ min: naira(5000), max: naira(5000) });
  });
});
