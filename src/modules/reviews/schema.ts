import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';
import { idParams, tokenQuery } from '../orders/schema.js';
import { usernameParams } from '../sellers/schema.js';
import { ownReview } from './shapes.js';

export { errorResponse, idParams, tokenQuery, usernameParams, ownReview };

export const reviewBody = z.object({
  rating: z.number().int().min(1).max(5),
  body: z.string().trim().max(1000).optional(),
}).strict();

export const removeBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

export const reviewListQuery = z.object({ limit: z.coerce.number().int().min(1).max(30).default(10), cursor: z.string().max(400).optional() });

const rating = z.object({ average: z.number(), count: z.number().int() });
const ratingOrNone = z.object({ average: z.number().nullable(), count: z.number().int() });

export const reviewView = z.object({
  id: z.uuid(), rating: z.number().int(), body: z.string().nullable(), reviewerName: z.string(), createdAt: z.string(), editedAt: z.string().nullable(),
  items: z.array(z.object({ kind: z.enum(['product', 'lodge']), productId: z.uuid().nullable(), lodgeSlug: z.string().nullable(), title: z.string() })),
});

export const submitResponse = z.object({ review: reviewView, rating });
export const editResponse = z.object({ review: ownReview, rating: ratingOrNone });
export const reviewListResponse = z.object({ summary: rating.nullable(), items: z.array(reviewView), nextCursor: z.string().nullable() });

export const adminReview = z.object({
  id: z.uuid(), kind: z.enum(['order', 'lodge']), reference: z.string(), rating: z.number().int(), body: z.string().nullable(),
  reviewerName: z.string(), reviewerEmail: z.string().nullable(), createdAt: z.string(), editedAt: z.string().nullable(), titles: z.array(z.string()),
  removed: z.object({ at: z.string(), reason: z.string() }).nullable(),
});
export const adminReviewListResponse = z.object({ summary: rating.nullable(), items: z.array(adminReview), nextCursor: z.string().nullable() });
export const removeResponse = z.object({ rating: ratingOrNone });
