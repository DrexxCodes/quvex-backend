import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Paystack signs the raw body with HMAC SHA512 and sends it as x-paystack-signature (hex). */
export function verifySignature(rawBody: Buffer | string, signature: string | undefined, key: string): boolean {
  if (!signature) return false;
  const expected = createHmac('sha512', key).update(rawBody).digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, 'hex');
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const signBody = (rawBody: Buffer | string, key: string): string => createHmac('sha512', key).update(rawBody).digest('hex');

/** Paystack retries with the identical body, so the hash of the body identifies a delivery. */
export const eventIdOf = (rawBody: Buffer | string): string => createHash('sha256').update(rawBody).digest('hex');
