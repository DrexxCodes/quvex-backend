import { z } from 'zod';

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});
export const idParams = z.object({ id: z.uuid() });

const status = z.enum(['pending', 'active', 'suspended', 'banned']);
const page = { limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() };

// ----------------------------------------------------------------------------------------------- businesses
export const businessesQuery = z.object({ status: status.optional(), q: z.string().trim().min(1).max(80).optional(), ...page });

export const businessRow = z.object({
  id: z.uuid(),
  storeName: z.string(),
  username: z.string(),
  kind: z.string(),
  status,
  badge: z.string().nullable(),
  ownerEmail: z.string().nullable(),
  ownerName: z.string().nullable(),
  statusReason: z.string().nullable(),
  suspendedUntil: z.string().nullable(),
  blockPublishing: z.boolean(),
  statusChangedAt: z.string().nullable(),
  openReports: z.number().int(),
  createdAt: z.string(),
});
export const businessesResponse = z.object({ items: z.array(businessRow), nextCursor: z.string().nullable() });

const auditRow = z.object({ id: z.uuid(), actorId: z.string().nullable(), actorEmail: z.string().nullable(), action: z.string(), entityType: z.string(), entityId: z.string().nullable(), details: z.record(z.string(), z.unknown()), createdAt: z.string() });
export const businessDetailResponse = z.object({ business: businessRow, history: z.array(auditRow) });
export const businessResponse = z.object({ business: businessRow });

const reason = z.string().trim().min(3).max(300);
export const suspendBody = z
  .object({ reason, durationDays: z.number().int().min(1).max(365).optional(), blockPublishing: z.boolean().default(false) })
  .strict();
export const banBody = z.object({ reason }).strict();

// ----------------------------------------------------------------------------------------------- reports
export const reportsQuery = z.object({
  status: z.enum(['open', 'dismissed', 'actioned', 'all']).default('open'),
  targetType: z.enum(['roommate_post', 'lodge', 'product', 'seller', 'chat_user', 'chat_room']).optional(),
  ...page,
});
export const reportRow = z.object({
  id: z.uuid(),
  targetType: z.enum(['roommate_post', 'lodge', 'product', 'seller', 'chat_user', 'chat_room']),
  targetId: z.uuid(),
  /** What the reported thing is called, and its state now. Null when it has been deleted. */
  targetLabel: z.string().nullable(),
  targetStatus: z.string().nullable(),
  /** The store (or person) the reported thing belongs to. */
  ownerLabel: z.string().nullable(),
  reason: z.string(),
  details: z.string().nullable(),
  reporterEmail: z.string().nullable(),
  status: z.enum(['open', 'dismissed', 'actioned']),
  handledNote: z.string().nullable(),
  handledAt: z.string().nullable(),
  /** Open reports on the same target, this one included. */
  openOnTarget: z.number().int(),
  createdAt: z.string(),
});
export const reportsResponse = z.object({ items: z.array(reportRow), nextCursor: z.string().nullable() });

/** `takedown` needs a note: it is what the owner reads. Dismiss may have one. */
export const handleReportBody = z
  .object({ action: z.enum(['dismiss', 'takedown']), note: z.string().trim().max(500).optional() })
  .strict()
  .refine((b) => b.action !== 'takedown' || (b.note !== undefined && b.note.length >= 3), { message: 'A takedown needs a reason of at least 3 characters', path: ['note'] });
export const handleReportResponse = z.object({ ok: z.literal(true), closed: z.number().int(), tookDown: z.boolean() });

// ----------------------------------------------------------------------------------------------- audit
export const auditQuery = z.object({
  area: z.string().trim().regex(/^[a-z_]+$/).max(40).optional(),
  entityType: z.string().trim().max(40).optional(),
  entityId: z.string().trim().max(100).optional(),
  actor: z.string().trim().max(120).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  q: z.string().trim().min(1).max(80).optional(),
  ...page,
});
export const auditResponse = z.object({ items: z.array(auditRow), nextCursor: z.string().nullable(), areas: z.array(z.string()) });
