import { z } from 'zod';
import { MAX_CART_LINES, MAX_LINE_QUANTITY } from './types.js';

export const cartLine = z.object({
  productId: z.uuid(),
  quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
  valueIds: z.array(z.uuid()).max(10).default([]),
});

export const cartBody = z.object({ items: z.array(cartLine).max(MAX_CART_LINES) }).strict();

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});

export const cartResponse = z.object({ items: z.array(z.object({ productId: z.uuid(), quantity: z.number().int(), valueIds: z.array(z.uuid()) })) });

const seller = z.object({ businessId: z.string(), username: z.string(), storeName: z.string(), logoUrl: z.string().nullable() });
const issue = z.object({
  code: z.enum(['unavailable', 'sold_out', 'insufficient_stock', 'missing_option', 'invalid_option', 'own_product']),
  message: z.string(),
  available: z.number().int().optional(),
});
export const quoteLine = z.object({
  key: z.string(),
  productId: z.string(),
  title: z.string(),
  coverUrl: z.string().nullable(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  basePriceKobo: z.number().int(),
  unitPriceKobo: z.number().int(),
  lineTotalKobo: z.number().int(),
  selections: z.array(z.object({ groupId: z.string(), group: z.string(), valueId: z.string(), label: z.string(), adjustmentKobo: z.number().int() })),
  seller,
  maxQuantity: z.number().int().nullable(),
  issues: z.array(issue),
});

export const quoteResponse = z.object({
  quote: z.object({
    groups: z.array(
      z.object({
        seller,
        feeMode: z.enum(['absorb', 'pass']),
        pickupAddress: z.string().nullable(),
        lines: z.array(quoteLine),
        subtotalKobo: z.number().int(),
        serviceFeeKobo: z.number().int(),
        totalKobo: z.number().int(),
      }),
    ),
    itemCount: z.number().int(),
    subtotalKobo: z.number().int(),
    serviceFeeKobo: z.number().int(),
    totalKobo: z.number().int(),
    shippingFeeKobo: z.number().int(),
    payable: z.boolean(),
  }),
});
