import { badRequest } from '../../lib/errors.js';
import { addDays, inclusiveDays, isRealDay } from '../../lib/lagos.js';
import type { CategoryShare, Range } from './types.js';

export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 366;

/**
 * The dashboard range in Africa/Lagos days. Nothing given means the last 30 days ending today; a `to` in the future is pulled back to today.
 * A range longer than a year is refused so one request cannot scan the whole ledger.
 */
export function resolveRange(input: { from?: string | undefined; to?: string | undefined }, today: string): Range & { days: number } {
  const to = input.to && isRealDay(input.to) ? (input.to > today ? today : input.to) : today;
  const from = input.from && isRealDay(input.from) ? input.from : addDays(to, -(DEFAULT_DAYS - 1));
  if (from > to) throw badRequest('The start day is after the end day');
  const days = inclusiveDays(from, to);
  if (days > MAX_DAYS) throw badRequest(`Pick a range of at most ${MAX_DAYS} days`);
  return { from, to, days };
}

/** The period of equal length that ends the day before `range` starts, for "vs previous period". */
export function previousRange(range: Range & { days: number }): Range {
  return { from: addDays(range.from, -range.days), to: addDays(range.from, -1) };
}

/** Biggest `keep` categories, everything smaller folded into "Other", with each one's share of the total. */
export function rollupCategories(rows: Array<{ name: string; revenueKobo: number }>, keep = 5): CategoryShare[] {
  const sorted = rows.filter((r) => r.revenueKobo > 0).sort((a, b) => b.revenueKobo - a.revenueKobo || a.name.localeCompare(b.name));
  const total = sorted.reduce((n, r) => n + r.revenueKobo, 0);
  if (!total) return [];
  const head = sorted.slice(0, keep);
  const rest = sorted.slice(keep).reduce((n, r) => n + r.revenueKobo, 0);
  const out = rest > 0 ? [...head, { name: 'Other', revenueKobo: rest }] : head;
  return out.map((r) => ({ name: r.name, revenueKobo: r.revenueKobo, share: r.revenueKobo / total }));
}
