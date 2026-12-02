import { describe, expect, it } from 'vitest';
import { nairaToKobo, percentOf } from '../src/lib/money.js';

describe('money', () => {
  it('converts naira to kobo', () => {
    expect(nairaToKobo(5000)).toBe(500_000);
    expect(nairaToKobo(19.99)).toBe(1999);
  });
  it('takes a percentage in integer kobo, rounding half up', () => {
    expect(percentOf(500_000, 5)).toBe(25_000);
    expect(percentOf(1999, 1.5)).toBe(30); // 29.985 -> 30
    expect(percentOf(100, 2.5)).toBe(3); // 2.5 -> 3
  });
  it('rejects non-integer kobo', () => {
    expect(() => percentOf(10.5, 5)).toThrow();
  });
});
