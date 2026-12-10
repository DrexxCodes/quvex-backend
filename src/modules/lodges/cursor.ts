import { badRequest } from '../../lib/errors.js';
import type { LodgeSort } from './types.js';

/** Keyset cursor for the public browse. It carries its sort, the last row's sort value (text, so timestamps keep their microseconds) and the id. */
export interface Cursor {
  s: LodgeSort;
  v: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;
const INTEGER_RE = /^\d{1,15}$/;

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/** 400 for anything this API did not make for the same sort. The values reach SQL casts, so they are validated here. */
export function decodeCursor(raw: string, sort: LodgeSort): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const c = parsed as Partial<Cursor> | null;
  if (!c || typeof c.s !== 'string' || typeof c.v !== 'string' || typeof c.id !== 'string') throw badRequest('Invalid cursor');
  if (c.s !== sort) throw badRequest('This cursor belongs to a different sort order');
  if (!UUID_RE.test(c.id) || !(sort === 'new' ? TIMESTAMP_RE : INTEGER_RE).test(c.v)) throw badRequest('Invalid cursor');
  return { s: c.s, v: c.v, id: c.id };
}
