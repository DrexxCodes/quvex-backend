import { z } from 'zod';
import { errorResponse, refundView } from '../orders/schema.js';

export { errorResponse, refundView };

export const refundBody = z
  .object({
    items: z.array(z.object({ orderItemId: z.uuid(), quantity: z.number().int().min(1).max(99) })).min(1).max(50),
    reason: z.string().trim().min(5, 'Tell us what went wrong').max(1000),
    photos: z.array(z.url().max(500)).max(3).default([]),
  })
  .strict();

export const escalateBody = z.object({ note: z.string().trim().max(1000).optional() }).strict();

export const sellerDecisionBody = z.discriminatedUnion('approve', [
  z.object({ approve: z.literal(true), restock: z.boolean().default(false) }).strict(),
  z.object({ approve: z.literal(false), reason: z.string().trim().min(5, 'Give the buyer a reason').max(500) }).strict(),
]);

export const adminDecisionBody = z.discriminatedUnion('approve', [
  z.object({ approve: z.literal(true), restock: z.boolean().default(false), note: z.string().trim().max(500).optional() }).strict(),
  z.object({ approve: z.literal(false), reason: z.string().trim().min(5, 'Give the buyer a reason').max(500) }).strict(),
]);

export const adminDirectBody = z
  .object({
    reason: z.string().trim().min(5).max(500),
    restock: z.boolean().default(false),
    /** Leave out to refund everything still left on the order. */
    items: z.array(z.object({ orderItemId: z.uuid(), quantity: z.number().int().min(1).max(99) })).min(1).max(50).optional(),
  })
  .strict();

export const adminListQuery = z.object({
  queue: z.enum(['needs_decision', 'open', 'history']).default('needs_decision'),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(400).optional(),
});

export const refundResponse = z.object({ refund: refundView });
export const adminRefundView = refundView.extend({ storeName: z.string(), buyerEmail: z.string() });
export const adminRefundResponse = z.object({ refund: adminRefundView });
export const adminRefundListResponse = z.object({ items: z.array(adminRefundView), nextCursor: z.string().nullable() });
