import { z } from 'zod';

/** The review that an order or lodge booking carries, for its page. Kept apart from schema.ts so orders and escrow can use it without a loop. */
export const ownReview = z.object({
  rating: z.number().int(),
  body: z.string().nullable(),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  editableUntil: z.string().nullable(),
  removed: z.boolean(),
  removalReason: z.string().nullable(),
});
