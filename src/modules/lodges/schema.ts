import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';
import { LODGE_ACTIONS, LODGE_LIMITS, LODGE_SORTS, LODGE_STATUSES, ROOM_TYPES } from './types.js';

export { errorResponse };

export const idParams = z.object({ id: z.uuid() });
export const slugParams = z.object({ slug: z.string().trim().min(3).max(120).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/) });

const emptyToNull = (v: string | null | undefined) => (v ? v : null);
const nullableText = (max: number) => z.string().trim().max(max).nullish().transform(emptyToNull);
const kobo = z.number().int().min(0).max(LODGE_LIMITS.maxKobo);
const mediaItem = z.object({ kind: z.enum(['image', 'video']).default('image'), url: z.url().max(1000) });
const dedupe = (list: string[]) => [...new Set(list)];

/**
 * A whole-lodge save. Every field has a default, so `{}` creates an empty draft. Media is replaced by exactly the list sent.
 * Drafts may be incomplete; the service enforces the publish rules whenever the lodge is, or is becoming, live.
 */
export const lodgeBody = z
  .object({
    title: z.string().trim().max(120).default(''),
    description: z.string().trim().max(5000).default(''),
    roomType: z.enum(ROOM_TYPES).nullish().transform((v) => v ?? null),
    annualRentKobo: kobo.default(0),
    cautionFeeKobo: kobo.default(0),
    agencyFeeKobo: kobo.default(0),
    state: nullableText(60),
    institution: nullableText(80),
    campus: nullableText(80),
    zone: nullableText(80),
    address: nullableText(200),
    amenities: z.array(z.string().trim().min(1).max(40)).max(LODGE_LIMITS.amenities).default([]).transform(dedupe),
    media: z.array(mediaItem).max(LODGE_LIMITS.images + 1).default([]),
    zoneId: z.uuid().nullish().transform((v) => v ?? null),
  })
  .superRefine((l, ctx) => {
    if (l.media.filter((m) => m.kind === 'image').length > LODGE_LIMITS.images) ctx.addIssue({ code: 'custom', path: ['media'], message: `Use at most ${LODGE_LIMITS.images} photos` });
    if (l.media.filter((m) => m.kind === 'video').length > 1) ctx.addIssue({ code: 'custom', path: ['media'], message: 'Only one video is allowed' });
    if (new Set(l.media.map((m) => m.url)).size !== l.media.length) ctx.addIssue({ code: 'custom', path: ['media'], message: 'The same file is attached twice' });
  });

export const statusBody = z.object({ action: z.enum(LODGE_ACTIONS) }).strict();

export const sellerListQuery = z.object({
  status: z.enum(LODGE_STATUSES).optional(),
  q: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(400).optional(),
});

export const browseQuery = z
  .object({
    q: z.string().trim().max(80).optional(),
    state: z.string().trim().max(60).optional(),
    campus: z.string().trim().max(80).optional(),
    zone: z.string().trim().max(80).optional(),
    zoneId: z.uuid().optional(),
    campusId: z.uuid().optional(),
    roomType: z.enum(ROOM_TYPES).optional(),
    minPrice: z.coerce.number().int().min(0).max(LODGE_LIMITS.maxKobo).optional(),
    maxPrice: z.coerce.number().int().min(0).max(LODGE_LIMITS.maxKobo).optional(),
    sort: z.enum(LODGE_SORTS).default('new'),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().max(400).optional(),
  })
  .refine((q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice, { message: 'minPrice cannot be above maxPrice', path: ['minPrice'] });

// ----------------------------------------------------------------------------------- responses
const mediaOut = z.object({ id: z.uuid(), kind: z.enum(['image', 'video']), url: z.string(), sortOrder: z.number().int() });
const issue = z.object({ field: z.enum(['title', 'description', 'rent', 'total', 'location', 'media']), message: z.string() });
const iso = z.string().nullable();

const lodgeFull = z.object({
  id: z.uuid(), slug: z.string(), title: z.string(), description: z.string(), status: z.enum(LODGE_STATUSES), roomType: z.enum(ROOM_TYPES).nullable(),
  annualRentKobo: z.number().int(), cautionFeeKobo: z.number().int(), agencyFeeKobo: z.number().int(), totalKobo: z.number().int(),
  state: z.string().nullable(), institution: z.string().nullable(), campus: z.string().nullable(), zone: z.string().nullable(), address: z.string().nullable(),
  amenities: z.array(z.string()), coverUrl: z.string().nullable(), zoneId: z.uuid().nullable(), media: z.array(mediaOut), rejectionReason: z.string().nullable(),
  submittedAt: iso, publishedAt: iso, expiresAt: iso, createdAt: z.string(), updatedAt: z.string(),
  publishIssues: z.array(issue), escrow: z.object({ id: z.uuid(), status: z.string() }).nullable(),
});
export const lodgeResponse = z.object({ lodge: lodgeFull });
export const okResponse = z.object({ ok: z.literal(true) });

const listItem = z.object({
  id: z.uuid(), slug: z.string(), title: z.string(), status: z.enum(LODGE_STATUSES), coverUrl: z.string().nullable(), totalKobo: z.number().int(), annualRentKobo: z.number().int(),
  campus: z.string().nullable(), zone: z.string().nullable(), state: z.string().nullable(), roomType: z.enum(ROOM_TYPES).nullable(), expiresAt: iso, updatedAt: z.string(), rejectionReason: z.string().nullable(),
});
export const sellerListResponse = z.object({ items: z.array(listItem), nextCursor: z.string().nullable(), counts: z.record(z.string(), z.number().int()) });

const badge = z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable();
const agentCard = z.object({ username: z.string(), storeName: z.string(), logoUrl: z.string().nullable(), kind: z.enum(['merchant', 'lodge_agent', 'student']), badge });
export const lodgeCard = z.object({
  id: z.uuid(), slug: z.string(), title: z.string(), coverUrl: z.string().nullable(), totalKobo: z.number().int(), annualRentKobo: z.number().int(), roomType: z.enum(ROOM_TYPES).nullable(),
  state: z.string().nullable(), campus: z.string().nullable(), zone: z.string().nullable(), publishedAt: iso, agent: agentCard,
});
export const browseResponse = z.object({ items: z.array(lodgeCard), nextCursor: z.string().nullable() });

export const detailResponse = z.object({
  lodge: lodgeCard.extend({
    description: z.string(), institution: z.string().nullable(), address: z.string().nullable(), cautionFeeKobo: z.number().int(), agencyFeeKobo: z.number().int(),
    amenities: z.array(z.string()), media: z.array(mediaOut), expiresAt: iso, availability: z.enum(['available', 'reserved', 'rented', 'expired']),
    quote: z.object({ subtotalKobo: z.number().int(), serviceFeeKobo: z.number().int(), totalKobo: z.number().int() }),
    autoReleaseDays: z.number().int(),
    agentInfo: agentCard.extend({ joinedAt: z.string() }),
  }),
});

// ----------------------------------------------------------------------------------- admin review queue
export const queueQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });
export const rejectBody = z.object({ reason: z.string().trim().min(5).max(500) }).strict();
const queueItem = z.object({ id: z.uuid(), title: z.string(), coverUrl: z.string().nullable(), totalKobo: z.number().int(), zone: z.string().nullable(), campus: z.string().nullable(), storeName: z.string(), submittedAt: iso });
export const queueResponse = z.object({ items: z.array(queueItem), nextCursor: z.string().nullable(), total: z.number().int() });
export const contactBody = z.object({ agree: z.literal(true, { error: 'Please tick the agreement first' }) }).strict();
export const contactResponse = z.object({ phone: z.string(), whatsapp: z.string().nullable(), message: z.string() });

export const reviewResponse = z.object({
  lodge: lodgeFull,
  business: z.object({ id: z.uuid(), storeName: z.string(), username: z.string(), kind: z.enum(['merchant', 'lodge_agent', 'student']), status: z.string(), contactPhone: z.string(), createdAt: z.string() }),
});
export const decisionResponse = z.object({ ok: z.literal(true), status: z.enum(['active', 'rejected']) });
