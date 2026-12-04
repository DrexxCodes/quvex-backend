import { describe, expect, it } from 'vitest';
import { publishIssues, UNTITLED } from '../src/modules/products/readiness.js';
import type { Readiness } from '../src/modules/products/readiness.js';

const ready: Readiness = {
  title: 'Leather tote bag',
  description: 'Hand stitched leather tote, fits a 15 inch laptop.',
  categoryId: '11111111-1111-4111-8111-111111111111',
  priceKobo: 25_000_00,
  compareAtPriceKobo: null,
  trackQuantity: false,
  stockQuantity: null,
  imageCount: 1,
};

const fields = (over: Partial<Readiness>) => publishIssues({ ...ready, ...over }).map((i) => i.field);

describe('publish readiness', () => {
  it('a complete product has no issues', () => {
    expect(publishIssues(ready)).toEqual([]);
  });

  it('an empty draft lists everything that is missing', () => {
    const all = publishIssues({ title: UNTITLED, description: null, categoryId: null, priceKobo: null, compareAtPriceKobo: null, trackQuantity: false, stockQuantity: null, imageCount: 0 });
    expect(all.map((i) => i.field)).toEqual(['title', 'description', 'category', 'price', 'media']);
  });

  it.each([
    ['a short title', { title: 'ab' }, 'title'],
    ['the placeholder title', { title: UNTITLED }, 'title'],
    ['a thin description', { description: 'short' }, 'description'],
    ['a free product', { priceKobo: 0 }, 'price'],
    ['no photo', { imageCount: 0 }, 'media'],
    ['tracked stock left blank', { trackQuantity: true, stockQuantity: null }, 'stock'],
    ['a compare-at price that is not higher', { compareAtPriceKobo: 25_000_00 }, 'compareAt'],
  ] as const)('flags %s', (_name, over, field) => {
    expect(fields(over)).toContain(field);
  });

  it('accepts tracked stock of zero and a higher compare-at price', () => {
    expect(fields({ trackQuantity: true, stockQuantity: 0, compareAtPriceKobo: 30_000_00 })).toEqual([]);
  });
});
