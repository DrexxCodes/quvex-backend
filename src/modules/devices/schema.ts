import { z } from 'zod';

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});

export const sessionView = z.object({
  id: z.uuid(),
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.string(),
  lastActiveAt: z.string(),
  /** The device making this request. It cannot be revoked here: use sign out. */
  current: z.boolean(),
});

export const pushDeviceView = z.object({
  /** sha256 of the push token. Also what the revoke call takes. */
  id: z.string().length(64),
  platform: z.string(),
  userAgent: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  tokenTail: z.string(),
  /** True when it registered from the login session of this request. */
  thisSession: z.boolean(),
});

export const devicesResponse = z.object({
  sessions: z.array(sessionView),
  pushDevices: z.array(pushDeviceView),
  /** False when push is not configured on the server (the list is then empty). */
  pushAvailable: z.boolean(),
});

export const sessionParams = z.object({ id: z.uuid() });
export const pushParams = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/) });
export const revokeOthersBody = z.object({ keepDeviceId: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();
export const revokedResponse = z.object({ ok: z.literal(true), removed: z.number().int() });
