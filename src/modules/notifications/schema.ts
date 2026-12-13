import { z } from 'zod';
import { isSafeLink } from '../../lib/link.js';

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});

export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(400).optional(),
  unread: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

export const notificationView = z.object({
  id: z.uuid(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  read: z.boolean(),
  createdAt: z.string(),
});

export const listResponse = z.object({ items: z.array(notificationView), nextCursor: z.string().nullable(), unread: z.number().int() });
export const unreadResponse = z.object({ unread: z.number().int() });

/** Either some ids or `all`, never both and never neither. */
export const readBody = z
  .object({ ids: z.array(z.uuid()).min(1).max(100).optional(), all: z.literal(true).optional() })
  .strict()
  .refine((b) => (b.ids ? 1 : 0) + (b.all ? 1 : 0) === 1, 'Send either ids or all');

export const deviceBody = z
  .object({ token: z.string().trim().min(20).max(4096), platform: z.enum(['web', 'android', 'ios']).default('web') })
  .strict();
export const unregisterBody = z.object({ token: z.string().trim().min(20).max(4096) }).strict();
export const okResponse = z.object({ ok: z.literal(true) });

export const idParams = z.object({ id: z.uuid() });
export const deletedResponse = z.object({ ok: z.literal(true), removed: z.number().int() });

// ------------------------------------------------------------------------------------------- admin messages
export const GROUPS = ['buyers', 'sellers', 'staff', 'all'] as const;

/** An app page ("/orders") or an https address. */
const link = z.string().trim().max(500).refine(isSafeLink, 'Use a page of the app (starting with /) or an https:// address');

export const sendBody = z
  .object({
    target: z.discriminatedUnion('type', [
      z.object({ type: z.literal('user'), email: z.string().trim().toLowerCase().pipe(z.email()) }).strict(),
      z.object({ type: z.literal('group'), group: z.enum(GROUPS) }).strict(),
    ]),
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(500),
    link: link.optional(),
    /** Also put it in each person's notification list (default). Off = push only. */
    inApp: z.boolean().default(true),
  })
  .strict();

export const sendResponse = z.object({
  id: z.uuid(),
  recipients: z.number().int(),
  pushDevices: z.number().int(),
  pushSent: z.number().int(),
  pushError: z.string().nullable(),
});

export const sentQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });
export const broadcastView = z.object({
  id: z.uuid(),
  audience: z.enum(['user', ...GROUPS]),
  targetEmail: z.string().nullable(),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  inApp: z.boolean(),
  recipients: z.number().int(),
  pushDevices: z.number().int(),
  pushSent: z.number().int(),
  pushError: z.string().nullable(),
  sentByEmail: z.string().nullable(),
  createdAt: z.string(),
});
export const sentResponse = z.object({ items: z.array(broadcastView), nextCursor: z.string().nullable() });

export const statusResponse = z.object({
  /** The server has Firebase credentials. */
  configured: z.boolean(),
  projectId: z.string().nullable(),
  /** "ok", or what went wrong reaching Firestore. */
  firestore: z.string(),
  devices: z.object({ total: z.number().int(), buyers: z.number().int(), sellers: z.number().int(), staff: z.number().int() }).nullable(),
});
