import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived signed tokens that carry a small JSON payload and expire: `<payload base64url>.<hmac>`. Nothing is stored.
 * `scope` keeps different token kinds from being swapped for each other. Used for the "account validated in this session" proof
 * and the one-time withdrawal confirmation that a correct PIN earns (PRD 5.8.1, 5.8.2).
 */
const key = (passphrase: string, scope: string) => Buffer.from(hkdfSync('sha256', passphrase, 'quvex-signed-payloads', `hmac-sha256 ${scope}`, 32));

export function signPayload(scope: string, payload: Record<string, string | number>, ttlSeconds: number, passphrase: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(now / 1000) + ttlSeconds })).toString('base64url');
  const mac = createHmac('sha256', key(passphrase, scope)).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/** The payload, or null when the token is malformed, forged or expired. */
export function readPayload(scope: string, token: string, passphrase: string, now = Date.now()): Record<string, string | number> | null {
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = createHmac('sha256', key(passphrase, scope)).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, string | number>;
    return typeof data.exp === 'number' && data.exp * 1000 > now ? data : null;
  } catch {
    return null;
  }
}
