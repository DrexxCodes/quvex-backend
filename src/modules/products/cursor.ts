import { badRequest } from '../../lib/errors.js';

/** Keyset cursor for the seller's own list: newest edit first, id as the tie breaker. */
export interface Cursor {
  v: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/** Values are validated because they reach SQL casts. */
export function decodeCursor(raw: string): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const c = parsed as Partial<Cursor> | null;
  if (!c || typeof c.v !== 'string' || typeof c.id !== 'string' || !UUID_RE.test(c.id) || !TIMESTAMP_RE.test(c.v)) throw badRequest('Invalid cursor');
  return { v: c.v, id: c.id };
}
