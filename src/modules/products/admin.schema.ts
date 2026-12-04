import { z } from 'zod';
import { businessStatusSchema, businessKindSchema } from '../auth/schema.js';
import { PRODUCT_STATUSES } from './types.js';
import { sellerProductSchema } from './schema.js';

export const queueQuery = z.object({
  q: z.string().trim().max(80).optional(),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const businessBrief = z.object({
  id: z.uuid(),
  storeName: z.string(),
  username: z.string(),
  status: businessStatusSchema,
  kind: businessKindSchema,
  logoUrl: z.string().nullable(),
});

export const queueResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      coverUrl: z.string().nullable(),
      priceKobo: z.number().int().nullable(),
      categoryName: z.string().nullable(),
      submittedAt: z.string(),
      business: businessBrief,
    }),
  ),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
});

export const reviewResponse = z.object({ product: sellerProductSchema, business: businessBrief });

export const rejectBody = z.object({ reason: z.string().trim().min(3, 'Tell the seller why').max(500) });
export const decisionResponse = z.object({ id: z.uuid(), status: z.enum(PRODUCT_STATUSES) });
