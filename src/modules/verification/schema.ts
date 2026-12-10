import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';

export { errorResponse };
export const idParams = z.object({ id: z.uuid() });

const kind = z.enum(['student', 'merchant', 'lodge_agent']);
const idType = z.enum(['student_id', 'smart_card', 'fees_receipt', 'nin', 'drivers_license', 'voters_card', 'passport']);
const status = z.enum(['pending', 'approved', 'rejected']);
const iso = z.string().nullable();

export const submitBody = z
  .object({
    kind,
    idType,
    idPath: z.string().min(10).max(200),
    selfiePath: z.string().min(10).max(200),
    extraPath: z.string().min(10).max(200).nullish().transform((v) => v ?? null),
    details: z.string().trim().max(500).nullish().transform((v) => v || null),
    /** The person saw the privacy notice (what is kept, who sees it, when it is deleted). */
    consent: z.literal(true, { error: 'Please accept the privacy notice to continue' }),
  })
  .strict();

export const alumniBody = z.object({ locationId: z.uuid() }).strict();
export const rejectBody = z.object({ reason: z.string().trim().min(5).max(500) }).strict();
export const queueQuery = z.object({ status: status.default('pending'), limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });

const summary = z.object({ id: z.uuid(), kind, status, idType, rejectionReason: z.string().nullable(), createdAt: z.string(), decidedAt: iso, purgeAt: iso, docsDeleted: z.boolean() });
export const summaryResponse = z.object({ verification: summary });
export const meResponse = z.object({
  badge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable(), badgeAt: iso, locationId: z.uuid().nullable(),
  business: z.object({ kind, status: z.enum(['pending', 'active', 'suspended', 'banned']), badge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable() }).nullable(),
  eligibleKind: kind, requireKyc: z.boolean(), purgeDays: z.number().int(), latest: summary.nullable(),
  canApply: z.boolean(), canDeleteDocs: z.boolean(), canUpgradeAlumni: z.boolean(),
});
export const deletedResponse = z.object({ deleted: z.number().int() });

const item = z.object({ id: z.uuid(), kind, status, name: z.string(), email: z.string(), storeName: z.string().nullable(), createdAt: z.string(), decidedAt: iso });
export const queueResponse = z.object({ items: z.array(item), nextCursor: z.string().nullable(), counts: z.record(z.string(), z.number().int()) });
export const reviewResponse = z.object({
  verification: item.extend({
    idType, details: z.string().nullable(), consentAt: z.string(), rejectionReason: z.string().nullable(), docsDeleted: z.boolean(), purgeAt: iso, phone: z.string().nullable(),
    business: z.object({ storeName: z.string(), username: z.string(), kind, status: z.string() }).nullable(), earlier: z.number().int(),
    idUrl: z.string().nullable(), selfieUrl: z.string().nullable(), extraUrl: z.string().nullable(),
  }),
});
export const decisionResponse = z.object({ ok: z.literal(true), status: z.enum(['approved', 'rejected']) });
