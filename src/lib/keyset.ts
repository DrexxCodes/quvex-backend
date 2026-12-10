import { badRequest } from './errors.js';

/** Keyset pagination cursor for lists ordered newest first: the last row's timestamp (as text, so microseconds survive) and id. */
export interface Keyset {
  t: string;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;

export const encodeKeyset = (k: Keyset): string => Buffer.from(JSON.stringify(k), 'utf8').toString('base64url');

/** 400 for anything this API did not make. The values reach SQL casts, so they are validated here. */
export function decodeKeyset(raw: string): Keyset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const k = parsed as Partial<Keyset> | null;
  if (!k || typeof k.t !== 'string' || typeof k.id !== 'string' || !TIMESTAMP_RE.test(k.t) || !UUID_RE.test(k.id)) throw badRequest('Invalid cursor');
  return { t: k.t, id: k.id };
}
