import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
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
