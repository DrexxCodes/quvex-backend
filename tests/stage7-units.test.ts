import { describe, expect, it } from 'vitest';
import { addDays, inclusiveDays } from '../src/lib/lagos.js';
import { DEFAULT_DAYS, MAX_DAYS, previousRange, resolveRange, rollupCategories } from '../src/modules/analytics/shape.js';
import { usernameParams } from '../src/modules/sellers/schema.js';
import { stockBody } from '../src/modules/inventory/schema.js';

describe('day maths', () => {
  it('moves across month and year ends and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
  });
  it('counts both ends', () => {
    expect(inclusiveDays('2026-03-01', '2026-03-01')).toBe(1);
    expect(inclusiveDays('2026-03-01', '2026-03-30')).toBe(30);
    expect(inclusiveDays('2026-12-25', '2027-01-03')).toBe(10);
  });
});

describe('dashboard range', () => {
  const today = '2026-12-06';
  it('defaults to the last 30 days ending today', () => {
    expect(resolveRange({}, today)).toEqual({ from: '2026-11-07', to: today, days: DEFAULT_DAYS });
  });
  it('keeps a chosen range and pulls a future end back to today', () => {
    expect(resolveRange({ from: '2026-12-01', to: '2026-12-03' }, today)).toEqual({ from: '2026-12-01', to: '2026-12-03', days: 3 });
    expect(resolveRange({ from: '2026-12-01', to: '2027-02-01' }, today).to).toBe(today);
  });
  it('a lone start runs to today, a lone end looks 30 days back', () => {
    expect(resolveRange({ from: '2026-12-04' }, today)).toEqual({ from: '2026-12-04', to: today, days: 3 });
    expect(resolveRange({ to: '2026-12-10' }, today).days).toBe(30);
  });
  it('refuses a backwards range and one over a year', () => {
    expect(() => resolveRange({ from: '2026-12-05', to: '2026-12-01' }, today)).toThrow(/after/);
    expect(() => resolveRange({ from: '2025-01-01', to: today }, today)).toThrow(String(MAX_DAYS));
    expect(resolveRange({ from: addDays(today, -(MAX_DAYS - 1)), to: today }, today).days).toBe(MAX_DAYS);
  });
  it('the previous period has the same length and ends the day before', () => {
    const r = resolveRange({ from: '2026-12-01', to: '2026-12-03' }, today);
    expect(previousRange(r)).toEqual({ from: '2026-11-28', to: '2026-11-30' });
    expect(inclusiveDays(previousRange(r).from, previousRange(r).to)).toBe(r.days);
  });
});

describe('category share', () => {
  it('keeps the biggest five, folds the rest into Other, and shares add to 1', () => {
    const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((name, i) => ({ name, revenueKobo: (7 - i) * 1000 }));
    const out = rollupCategories(rows);
    expect(out.map((r) => r.name)).toEqual(['A', 'B', 'C', 'D', 'E', 'Other']);
    expect(out.at(-1)?.revenueKobo).toBe(3000);
    expect(out.reduce((n, r) => n + r.share, 0)).toBeCloseTo(1);
  });
  it('has no Other when everything fits, drops zero rows, and is empty with no sales', () => {
    expect(rollupCategories([{ name: 'A', revenueKobo: 5 }, { name: 'B', revenueKobo: 0 }]).map((r) => r.name)).toEqual(['A']);
    expect(rollupCategories([])).toEqual([]);
  });
});

describe('request schemas', () => {
  it('the store URL works with or without the @', () => {
    expect(usernameParams.parse({ username: '@Drexx_Store' }).username).toBe('drexx_store');
    expect(usernameParams.parse({ username: 'drexx_store' }).username).toBe('drexx_store');
    expect(usernameParams.safeParse({ username: '@@x' }).success).toBe(false);
    expect(usernameParams.safeParse({ username: "a'; drop table" }).success).toBe(false);
  });
  it('a bulk stock edit is 1 to 100 whole non-negative numbers', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(stockBody.safeParse({ updates: [{ productId: id, quantity: 0 }] }).success).toBe(true);
    expect(stockBody.safeParse({ updates: [] }).success).toBe(false);
    expect(stockBody.safeParse({ updates: [{ productId: id, quantity: -1 }] }).success).toBe(false);
    expect(stockBody.safeParse({ updates: [{ productId: id, quantity: 1.5 }] }).success).toBe(false);
    expect(stockBody.safeParse({ updates: Array.from({ length: 101 }, () => ({ productId: id, quantity: 1 })) }).success).toBe(false);
  });
});
