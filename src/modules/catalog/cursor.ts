import { badRequest } from '../../lib/errors.js';
import type { ProductSort } from './types.js';

/**
 * Keyset pagination cursor. It carries the sort it was made for, the last row's sort value (as text, so
 * Postgres microsecond timestamps survive the round trip) and the last row's id as the tie breaker.
 */
export interface Cursor {
  s: ProductSort;
  v: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;
const INTEGER_RE = /^\d{1,15}$/;

const valueOk = (sort: ProductSort, v: string) => (sort === 'new' ? TIMESTAMP_RE.test(v) : INTEGER_RE.test(v));

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/** Throws a 400 for anything that is not a cursor this API made for the same sort. Values are validated because they reach SQL casts. */
export function decodeCursor(raw: string, sort: ProductSort): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const c = parsed as Partial<Cursor> | null;
  if (!c || typeof c.s !== 'string' || typeof c.v !== 'string' || typeof c.id !== 'string') throw badRequest('Invalid cursor');
  if (c.s !== sort) throw badRequest('This cursor belongs to a different sort order');
  if (!UUID_RE.test(c.id) || !valueOk(sort, c.v)) throw badRequest('Invalid cursor');
  return { s: c.s, v: c.v, id: c.id };
}
