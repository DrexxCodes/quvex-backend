import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';
import { ownReview } from '../reviews/shapes.js';
import { DISPUTE_PHOTO_LIMIT, ESCROW_STATUSES } from './types.js';

export { errorResponse };

export const idParams = z.object({ id: z.uuid() });
const photos = z.array(z.url().max(1000)).max(DISPUTE_PHOTO_LIMIT).default([]);

export const checkoutBody = z
  .object({
    lodgeId: z.uuid(),
    contactName: z.string().trim().min(2).max(80),
    contactPhone: z.string().trim().min(7).max(20).regex(/^[0-9+()\-\s]+$/, 'Enter a valid phone number'),
    /** The student ticked the agreement: the lodge was introduced through Quvex and the agency fee shown is disclosed (PRD 5.17). */
    acceptTerms: z.literal(true, { error: 'Please accept the booking agreement to continue' }),
    idempotencyKey: z.string().trim().min(8).max(100),
  })
  .strict();
export const verifyBody = z.object({ reference: z.string().trim().min(8).max(100) }).strict();

export const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });
export const sellerListQuery = listQuery.extend({ status: z.enum(ESCROW_STATUSES).optional() });
export const adminListQuery = listQuery.extend({ queue: z.enum(['disputed', 'held', 'refunds', 'history']).default('disputed'), q: z.string().trim().max(60).optional() });

export const disputeBody = z.object({ reason: z.string().trim().min(10, 'Tell us what went wrong (at least 10 characters)').max(1000), photos }).strict();
export const noteBody = z.object({ body: z.string().trim().min(1).max(2000), photos }).strict();
export const resolveBody = z
  .object({
    outcome: z.enum(['release', 'partial_refund', 'refund']),
    refundKobo: z.number().int().positive().max(100_000_000_000).optional(),
    note: z.string().trim().min(5, 'Say why, in a sentence or two').max(1000),
  })
  .strict();

// ----------------------------------------------------------------------------- responses
const iso = z.string().nullable();
const refundStatus = z.enum(['none', 'pending', 'processing', 'done', 'failed']);
export const summary = z.object({
  id: z.uuid(), number: z.string(), status: z.enum(ESCROW_STATUSES), title: z.string(), coverUrl: z.string().nullable(), totalKobo: z.number().int(), createdAt: z.string(),
  releaseAt: iso, refundStatus, storeName: z.string(), buyerEmail: z.string().optional(),
});
export const pageResponse = z.object({ items: z.array(summary), nextCursor: z.string().nullable() });
export const sellerPageResponse = pageResponse.extend({ counts: z.record(z.string(), z.number().int()) });
export const adminPageResponse = sellerPageResponse;

const dispute = z.object({
  id: z.uuid(), status: z.enum(['open', 'resolved', 'withdrawn']), openedByRole: z.enum(['buyer', 'seller']), reason: z.string(), outcome: z.enum(['release', 'partial_refund', 'refund']).nullable(),
  refundKobo: z.number().int(), resolutionNote: z.string().nullable(), createdAt: z.string(), resolvedAt: iso,
  messages: z.array(z.object({ id: z.uuid(), authorRole: z.enum(['buyer', 'seller', 'admin']), body: z.string(), photos: z.array(z.string()), createdAt: z.string() })),
});

export const view = summary.extend({
  party: z.enum(['buyer', 'seller', 'admin']),
  listing: z.object({ id: z.uuid().nullable(), slug: z.string().nullable(), location: z.string() }),
  amounts: z.object({ annualRentKobo: z.number().int(), cautionFeeKobo: z.number().int(), agencyFeeKobo: z.number().int(), subtotalKobo: z.number().int(), serviceFeeKobo: z.number().int(), totalKobo: z.number().int() }),
  feeMode: z.enum(['absorb', 'pass']),
  platformFeeKobo: z.number().int().optional(),
  sellerNetKobo: z.number().int().optional(),
  paidAt: iso, disputedAt: iso, releasedAt: iso, resolvedAt: iso, resolution: z.string().nullable(),
  releasedKobo: z.number().int(), refundedKobo: z.number().int(), refundFailure: z.string().nullable(),
  agent: z.object({ storeName: z.string(), username: z.string(), logoUrl: z.string().nullable(), badge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable(), phone: z.string().nullable(), whatsapp: z.string().nullable() }),
  buyer: z.object({ name: z.string(), email: z.string(), phone: z.string() }),
  events: z.array(z.object({ id: z.uuid(), kind: z.string(), message: z.string(), actorRole: z.string().nullable(), createdAt: z.string() })),
  dispute: dispute.nullable(),
  autoReleaseDays: z.number().int(),
  review: ownReview.nullable(),
  can: z.object({ review: z.boolean(), editReview: z.boolean(), confirm: z.boolean(), openDispute: z.boolean(), withdrawDispute: z.boolean(), addNote: z.boolean(), resolve: z.boolean(), retryRefund: z.boolean() }),
});
export const viewResponse = z.object({ booking: view });

export const checkoutResponse = z.object({ escrowId: z.uuid(), reference: z.string(), authorizationUrl: z.string(), totalKobo: z.number().int() });
export const verifyResponse = z.object({ status: z.enum(['paid', 'pending', 'failed']), escrowId: z.uuid().nullable(), reference: z.string(), reason: z.literal('listing_taken').optional() });

/** Money in escrow, shared by the wallet summary, the seller overview and the admin summary. */
export const escrowHeldSchema = z.object({
  heldKobo: z.number().int(),
  disputedKobo: z.number().int(),
  heldCount: z.number().int(),
  disputedCount: z.number().int(),
  nextReleaseAt: z.string().nullable(),
});
