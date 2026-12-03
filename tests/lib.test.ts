import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../src/modules/catalog/cursor.js';
import { slugify } from '../src/lib/slug.js';
import { buildSet, escapeLike } from '../src/lib/sql.js';

describe('slugify', () => {
  it('makes url safe slugs', () => {
    expect(slugify('Phones & Tablets')).toBe('phones-and-tablets');
    expect(slugify('  Fashion   (Men) ')).toBe('fashion-men');
    expect(slugify('Café Équipement')).toBe('cafe-equipement');
  });
  it('returns an empty string when nothing usable is left, and respects the 60 char limit', () => {
    expect(slugify('!!! ???')).toBe('');
    const long = slugify('a'.repeat(30) + ' ' + 'b'.repeat(40));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith('-')).toBe(false);
  });
});

describe('buildSet', () => {
  const cols = { name: 'name', imageUrl: 'image_url', isActive: 'is_active' };
  it('skips undefined, keeps null, numbers params from the offset', () => {
    expect(buildSet({ name: 'A', imageUrl: null, isActive: undefined, evil: 'x' }, cols, 2)).toEqual({
      sql: 'name = $2, image_url = $3',
      values: ['A', null],
    });
  });
  it('returns null for an empty patch and ignores keys outside the whitelist', () => {
    expect(buildSet({}, cols)).toBeNull();
    expect(buildSet({ 'name; drop table x': 1 }, cols)).toBeNull();
  });
});

describe('escapeLike', () => {
  it('makes wildcards literal', () => {
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
  });
});

describe('cursor', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  it('round trips for every sort', () => {
    const ts = '2026-12-02 10:15:30.123456+00';
    expect(decodeCursor(encodeCursor({ s: 'new', v: ts, id }), 'new')).toEqual({ s: 'new', v: ts, id });
    expect(decodeCursor(encodeCursor({ s: 'price_asc', v: '500000', id }), 'price_asc').v).toBe('500000');
    expect(decodeCursor(encodeCursor({ s: 'popular', v: '12', id }), 'popular').v).toBe('12');
  });
  it('rejects garbage, a different sort, and values that could reach a SQL cast', () => {
    expect(() => decodeCursor('not-a-cursor', 'new')).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(encodeCursor({ s: 'price_asc', v: '1', id }), 'new')).toThrow(/different sort/);
    expect(() => decodeCursor(encodeCursor({ s: 'price_asc', v: "1; drop table products", id }), 'price_asc')).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(encodeCursor({ s: 'new', v: '500', id }), 'new')).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(encodeCursor({ s: 'popular', v: '1', id: 'nope' }), 'popular')).toThrow(/Invalid cursor/);
  });
});
