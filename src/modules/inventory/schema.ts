import { z } from 'zod';
import { errorResponse } from '../settings/schema.js';

export { errorResponse };

export const MAX_BULK = 100;

export const listQuery = z.object({
  filter: z.enum(['all', 'low', 'out', 'untracked']).default('all'),
  q: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(400).optional(),
});
export const movementsQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });
export const productParams = z.object({ id: z.uuid() });

export const stockBody = z.object({
  updates: z.array(z.object({
    productId: z.uuid(),
    variationValueId: z.uuid().nullish(),
    quantity: z.number().int().min(0).max(1_000_000),
    note: z.string().trim().max(300).optional(),
  })).min(1).max(MAX_BULK),
});

const variant = z.object({ id: z.uuid(), group: z.string(), label: z.string(), quantity: z.number().int().nullable(), held: z.number().int() });
const item = z.object({
  id: z.uuid(), title: z.string(), coverUrl: z.string().nullable(), sku: z.string().nullable(), status: z.enum(['pending_review', 'active', 'paused', 'sold_out']),
  trackQuantity: z.boolean(), stockQuantity: z.number().int().nullable(), lowStockThreshold: z.number().int().nullable(), held: z.number().int(), low: z.boolean(), variants: z.array(variant),
});
export const listResponse = z.object({
  items: z.array(item), nextCursor: z.string().nullable(),
  counts: z.object({ all: z.number().int(), low: z.number().int(), out: z.number().int(), untracked: z.number().int() }),
});
export const alertsResponse = z.object({
  items: z.array(z.object({ id: z.uuid(), productId: z.uuid(), title: z.string(), coverUrl: z.string().nullable(), variationLabel: z.string().nullable(), quantity: z.number().int(), threshold: z.number().int(), createdAt: z.string() })),
});
export const movementsResponse = z.object({
  items: z.array(z.object({ id: z.uuid(), kind: z.enum(['initial', 'sale', 'restock', 'adjustment', 'reservation_release']), delta: z.number().int(), quantityAfter: z.number().int(), note: z.string().nullable(), variationLabel: z.string().nullable(), createdAt: z.string() })),
  nextCursor: z.string().nullable(),
});
export const stockResponse = z.object({ updated: z.array(z.object({ productId: z.uuid(), variationValueId: z.uuid().nullable(), quantity: z.number().int() })), changed: z.number().int() });
