import { describe, expect, it } from 'vitest';
import { averageOf, nextRating, ratingView, reviewerName } from '../src/lib/rating.js';

describe('seller rating rule', () => {
  it('has no average until the first review', () => {
    expect(averageOf({ sum: 0, count: 0 })).toBeNull();
    expect(ratingView(null, 0)).toBeNull();
    expect(ratingView('4.5', 12)).toEqual({ average: 4.5, count: 12 });
  });

  it('one more review: (sum + stars) / (count + 1), to one decimal', () => {
    let t = { sum: 0, count: 0 };
    const seen: number[] = [];
    for (const stars of [5, 4, 4, 3, 5, 2]) {
      const n = nextRating(t, stars);
      seen.push(n.average);
      t = { sum: n.sum, count: n.count };
    }
    expect(seen).toEqual([5, 4.5, 4.3, 4, 4.2, 3.8]);
    expect(t).toEqual({ sum: 23, count: 6 });
  });

  it('rejects anything but 1 to 5 whole stars', () => {
    for (const bad of [0, 6, 2.5, Number.NaN, -1]) expect(() => nextRating({ sum: 0, count: 0 }, bad)).toThrow(RangeError);
  });

  it('never drifts, unlike rebuilding the total from a rounded average', () => {
    // The tempting shortcut: total = round(average * count), then add the new stars. The average is only stored to one decimal,
    // so once there are more than about ten reviews the rebuilt total can be off by whole stars, and every later average inherits it.
    const stars = Array.from({ length: 400 }, (_, i) => [5, 5, 4, 5, 3, 5, 4, 1][i % 8]!);
    let exact = { sum: 0, count: 0 };
    let shortcut = { avg: 0, count: 0 };
    for (const s of stars) {
      exact = { sum: exact.sum + s, count: exact.count + 1 };
      shortcut = { avg: Math.round(((Math.round(shortcut.avg * shortcut.count) + s) / (shortcut.count + 1)) * 10) / 10, count: shortcut.count + 1 };
    }
    const truth = Math.round((exact.sum / exact.count) * 10) / 10;
    expect(averageOf(exact)).toBe(truth);
    expect(shortcut.avg).not.toBe(truth);
  });
});

describe('reviewer name', () => {
  it('shows a first name and a last initial', () => {
    expect(reviewerName('Ada Okafor')).toBe('Ada O.');
    expect(reviewerName('  ada   nwosu  eze ')).toBe('ada E.');
    expect(reviewerName('Chidi')).toBe('Chidi');
    expect(reviewerName('')).toBe('Buyer');
    expect(reviewerName(null)).toBe('Buyer');
  });
});
