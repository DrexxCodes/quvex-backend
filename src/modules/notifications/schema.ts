import { z } from 'zod';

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
