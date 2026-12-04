import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../src/modules/products/cursor.js';

const id = '11111111-1111-4111-8111-111111111111';

describe('seller list cursor', () => {
  it('round trips a Postgres timestamp with microseconds', () => {
    const c = { v: '2026-12-03 05:30:00.123456+01', id };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });

  it('rejects anything that could reach a SQL cast', () => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(() => decodeCursor('%%%')).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(enc({ v: "2026-12-03'; drop table products;--", id }))).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(enc({ v: '2026-12-03 05:30:00+01', id: 'nope' }))).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(enc({ v: 5, id }))).toThrow(/Invalid cursor/);
  });
});
