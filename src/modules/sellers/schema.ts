import { z } from 'zod';
import { USERNAME_RE } from '../auth/schema.js';
import { errorResponse, productListResponse, sortSchema } from '../catalog/schema.js';

export { errorResponse, productListResponse };

/** The URL carries the username with or without the leading "@"; both resolve to one store. */
export const usernameParams = z.object({
  username: z.string().trim().toLowerCase().transform((v) => v.replace(/^@/, '')).pipe(z.string().regex(USERNAME_RE, 'Not a valid username')),
});

export const sellerProductsQuery = z.object({
  q: z.string().trim().max(80).optional(),
  sort: sortSchema.default('new'),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const sellerProfileResponse = z.object({
  seller: z.object({
    id: z.uuid(), username: z.string(), storeName: z.string(), logoUrl: z.string().nullable(), bannerUrl: z.string().nullable(), bio: z.string().nullable(),
    kind: z.enum(['merchant', 'lodge_agent', 'student']), badge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable(), active: z.boolean(), joinedAt: z.string(), productCount: z.number().int(), soldCount: z.number().int(),
    rating: z.object({ average: z.number(), count: z.number().int() }).nullable(),
  }),
});
