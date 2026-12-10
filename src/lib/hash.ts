import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Salted, slow hashes for the transaction PIN and the security answers (PRD 5.8.2). Format: `scrypt$<salt>$<hash>` (base64).
 * The value is first run through HMAC-SHA256 with a pepper derived from SECRET_ENCRYPTION_KEY, so a copy of the table alone
 * cannot be brute forced (a 4 digit PIN has only 10,000 possibilities). Plain values are never stored or logged.
 */
const KEYLEN = 32;
const COST = { N: 16384, r: 8, p: 1 };

const derive = (plain: string, pepper: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const pre = createHmac('sha256', pepper).update(plain).digest();
    scrypt(pre, salt, KEYLEN, COST, (err, key) => (err ? reject(err) : resolve(key)));
  });

export async function hashSecret(plain: string, pepper: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await derive(plain, pepper, salt)).toString('base64')}`;
}

export async function verifySecret(plain: string, stored: string, pepper: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await derive(plain, pepper, Buffer.from(salt, 'base64'));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Security answers are trimmed, lowercased and have inner spaces collapsed before hashing, so "  Rex " matches "rex". */
export const normalizeAnswer = (answer: string): string => answer.trim().toLowerCase().replace(/\s+/g, ' ');

export const sha256Hex = (text: string): string => createHmac('sha256', 'quvex-token-hash').update(text).digest('hex');
