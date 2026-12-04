import { z } from 'zod';
import { PUBLIC_KEY_RE, SECRET_KEY_RE } from '../../providers/paystack/keys.js';

const mode = z.enum(['test', 'live']).nullable();
const secretStatus = z.object({ set: z.boolean(), hint: z.string().nullable(), updatedAt: z.string().nullable() });

export const paystackStatusResponse = z.object({
  configured: z.boolean(),
  mode,
  publicKey: secretStatus,
  secretKey: secretStatus,
  webhookSecret: secretStatus,
});

const secretKey = z.string().trim().regex(SECRET_KEY_RE, 'Not a Paystack secret key (starts with sk_test_ or sk_live_)');
const publicKey = z.string().trim().regex(PUBLIC_KEY_RE, 'Not a Paystack public key (starts with pk_test_ or pk_live_)');
const webhookSecret = z.string().trim().min(8, 'At least 8 characters').max(200).regex(/^\S+$/, 'No spaces');

/** Send only the keys being changed. Format is checked here, then a secret key is verified with Paystack before saving. */
export const saveKeysBody = z
  .object({ publicKey: publicKey.optional(), secretKey: secretKey.optional(), webhookSecret: webhookSecret.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one key');

/** Keys here are NOT format-checked by the schema: a malformed key is a normal test result ("invalid"), not a 400. */
export const testKeysBody = z.object({ secretKey: z.string().trim().max(200).optional(), publicKey: z.string().trim().max(200).optional() }).strict();

export const testReportResponse = z.object({
  result: z.enum(['valid', 'invalid', 'unreachable', 'not_configured']),
  mode,
  message: z.string(),
  publicKeyMatches: z.boolean().nullable(),
  checkedAt: z.string(),
});

export const startResponse = z.object({ reference: z.string(), authorizationUrl: z.string(), amountKobo: z.number().int() });
export const verifyBody = z.object({ reference: z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_.-]+$/) });
export const verifyResponse = z.object({ status: z.enum(['paid', 'pending', 'failed']), amountKobo: z.number().int(), reference: z.string() });

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});
