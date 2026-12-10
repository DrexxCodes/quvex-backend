import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';
import { ROOMMATE_LIMITS, ROOMMATE_STATUSES } from './types.js';

export { errorResponse };
export const idParams = z.object({ id: z.uuid() });
export const refParams = z.object({ ref: z.string().trim().regex(/^RM-[A-Z0-9]{6}$/, 'Not a roommate reference') });

const gender = z.enum(['male', 'female']);
const preferred = z.enum(['male', 'female', 'any']);
const phone = z.string().trim().min(7).max(20).regex(/^[0-9+()\-\s]+$/, 'Enter a valid phone number');

export const postBody = z
  .object({
    zoneId: z.uuid(),
    apartmentArea: z.string().trim().min(3).max(120),
    moveInDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-01-15'),
    houseNotes: z.string().trim().max(ROOMMATE_LIMITS.notes).default(''),
    ownGender: gender,
    preferredGender: preferred,
    /** What the new roommate would pay towards the rent, in kobo. */
    rentSplitKobo: z.number().int().min(100).max(100_000_000_000),
    /** The student says the apartment is already paid for. An admin checks it when approvals are on. */
    apartmentPaid: z.literal(true, { error: 'You can only post once the apartment is paid for' }),
    contactPhone: phone,
    whatsapp: phone.nullish().transform((v) => v ?? null),
    photos: z.array(z.url().max(1000)).min(1, 'Add at least one photo').max(ROOMMATE_LIMITS.photos),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (new Set(v.photos).size !== v.photos.length) ctx.addIssue({ code: 'custom', path: ['photos'], message: 'The same photo is attached twice' });
  });

export const actionBody = z.object({ action: z.enum(['renew', 'fill', 'remove']) }).strict();

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const browseQuery = z
  .object({
    zoneId: z.uuid().optional(), campusId: z.uuid().optional(), gender: gender.optional(), lookingAs: gender.optional(),
    minBudget: z.coerce.number().int().min(0).max(100_000_000_000).optional(), maxBudget: z.coerce.number().int().min(0).max(100_000_000_000).optional(),
    moveInFrom: date.optional(), moveInTo: date.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional(),
  })
  .refine((q) => q.minBudget === undefined || q.maxBudget === undefined || q.minBudget <= q.maxBudget, { message: 'minBudget cannot be above maxBudget', path: ['minBudget'] })
  .refine((q) => !q.moveInFrom || !q.moveInTo || q.moveInFrom <= q.moveInTo, { message: 'moveInFrom cannot be after moveInTo', path: ['moveInFrom'] });

export const reportBody = z
  .object({
    targetType: z.enum(['roommate_post', 'lodge', 'product', 'seller']),
    targetId: z.uuid(),
    reason: z.enum(['scam', 'fake', 'unsafe', 'wrong_info', 'already_taken', 'abuse', 'other']),
    details: z.string().trim().max(500).nullish().transform((v) => v || null),
  })
  .strict();

export const queueQuery = z.object({ status: z.enum(ROOMMATE_STATUSES).default('pending_review'), limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });
export const rejectBody = z.object({ reason: z.string().trim().min(5).max(500) }).strict();

// ----------------------------------------------------------------------------- responses
const iso = z.string().nullable();
const badge = z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable();
const card = z.object({
  id: z.uuid(), ref: z.string(), coverUrl: z.string().nullable(), zone: z.string(), campus: z.string(), apartmentArea: z.string(), moveInDate: z.string(), rentSplitKobo: z.number().int(),
  ownGender: gender, preferredGender: preferred, publishedAt: iso, author: z.object({ name: z.string(), badge, avatarSeed: z.string() }),
});
export const browseResponse = z.object({ items: z.array(card), nextCursor: z.string().nullable() });
const post = card.extend({ houseNotes: z.string(), photos: z.array(z.string()), expiresAt: iso, status: z.enum(ROOMMATE_STATUSES), institution: z.string(), state: z.string() });
export const postResponse = z.object({ post });
const mine = post.extend({ zoneId: z.uuid(), contactPhone: z.string(), whatsapp: z.string().nullable(), rejectionReason: z.string().nullable() });
export const mineResponse = z.object({ post: mine });
export const mineListResponse = z.object({ items: z.array(mine) });
export const contactResponse = z.object({ phone: z.string(), whatsapp: z.string().nullable(), message: z.string() });
export const okResponse = z.object({ ok: z.literal(true) });
export const queueResponse = z.object({
  items: z.array(z.object({ id: z.uuid(), ref: z.string(), coverUrl: z.string().nullable(), zone: z.string(), campus: z.string(), apartmentArea: z.string(), rentSplitKobo: z.number().int(), authorName: z.string(), createdAt: z.string(), reports: z.number().int() })),
  nextCursor: z.string().nullable(), pending: z.number().int(),
});
export const reviewResponse = z.object({ post: mine.extend({ authorEmail: z.string() }) });
