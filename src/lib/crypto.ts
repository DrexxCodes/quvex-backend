import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.js';

/**
 * AES-256-GCM for secrets stored in the database (Paystack keys). Format: `v1.<iv>.<tag>.<ciphertext>` (base64url).
 * The secret's name is bound in as additional authenticated data, so a ciphertext copied onto another row fails to decrypt.
 * The 32-byte key is derived (HKDF-SHA256) from SECRET_ENCRYPTION_KEY, which must be at least 32 characters.
 */
const VERSION = 'v1';

function deriveKey(passphrase: string): Buffer {
  return Buffer.from(hkdfSync('sha256', passphrase, 'quvex-platform-secrets', 'aes-256-gcm v1', 32));
}

export function encryptSecret(plain: string, name: string, passphrase: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase), iv);
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

export function decryptSecret(stored: string, name: string, passphrase: string): string {
  const [version, iv, tag, ct] = stored.split('.');
  if (version !== VERSION || !iv || !tag || !ct) throw new Error('Unsupported secret format');
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase), Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(name, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

/** Display value that is safe to send to the browser: keeps a `sk_live_` style prefix and the last 4 characters. */
export function maskSecret(value: string): string {
  const prefix = /^[a-z]{2}_(?:test|live)_/.exec(value)?.[0] ?? '';
  return `${prefix}••••••••${value.slice(-4)}`;
}

export const secretsUnavailable = () =>
  new AppError(503, 'SECRETS_NOT_CONFIGURED', 'Storing keys needs SECRET_ENCRYPTION_KEY (at least 32 characters) in the backend environment.');

/**
 * Signed link tokens (guest order tracking). The token is HMAC-SHA256(key derived from SECRET_ENCRYPTION_KEY, "<scope>:<id>"),
 * so nothing is stored: the backend can always recompute it, check it, or re-issue it (Stage 10 emails will carry the link).
 * `scope` keeps tokens for different things from being swapped for each other.
 */
export function signToken(scope: string, id: string, passphrase: string): string {
  const key = Buffer.from(hkdfSync('sha256', passphrase, 'quvex-link-tokens', 'hmac-sha256 v1', 32));
  return createHmac('sha256', key).update(`${scope}:${id}`).digest('base64url');
}

/** Constant time comparison, so a wrong token leaks nothing about the right one. */
export function verifyToken(scope: string, id: string, token: string, passphrase: string): boolean {
  const expected = Buffer.from(signToken(scope, id, passphrase));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
