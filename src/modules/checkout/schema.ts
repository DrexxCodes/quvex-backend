import { z } from 'zod';
import { cartLine } from '../cart/schema.js';
import { MAX_CART_LINES } from '../cart/types.js';

export { errorResponse } from '../cart/schema.js';

/** Nigerian numbers in any common spelling: 08012345678, +2348012345678, 234 801 234 5678. Digits only after cleaning. */
const phone = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s()-]/g, ''))
  .pipe(z.string().regex(/^\+?\d{7,15}$/, 'Enter a valid phone number'));

const text = (min: number, max: number, label: string) =>
  z.string().trim().min(min, `${label} is too short`).max(max, `${label} is too long`);

export const checkoutBody = z
  .object({
    /** One random value per Pay click. A double tap or a retry returns the same checkout instead of a second one. */
    idempotencyKey: z.string().trim().min(8).max(100),
    items: z.array(cartLine).min(1, 'Your cart is empty').max(MAX_CART_LINES),
    contact: z.object({
      name: text(2, 80, 'Name'),
      email: z.email().trim().toLowerCase().max(254),
      phone,
    }),
    /** delivery: the seller ships and the buyer pays the flat shipping fee. pickup: free, collected at the seller's address. */
    fulfilment: z.enum(['delivery', 'pickup']).default('delivery'),
    delivery: z
      .object({
        address: text(5, 200, 'Address'),
        city: text(2, 80, 'City'),
        state: text(2, 60, 'State'),
        landmark: z.string().trim().max(120).optional(),
        note: z.string().trim().max(300).optional(),
      })
      .optional(),
  })
  .strict()
  .refine((v) => v.fulfilment === 'pickup' || v.delivery !== undefined, { message: 'Enter a delivery address', path: ['delivery'] });

export const verifyBody = z.object({ reference: z.string().trim().min(8).max(100) }).strict();

export const checkoutStartResponse = z.object({
  checkoutId: z.uuid(),
  reference: z.string(),
  authorizationUrl: z.string(),
  totalKobo: z.number().int(),
  accessToken: z.string(),
  orders: z.array(z.object({ id: z.uuid(), orderNumber: z.string() })),
});

export const verifyResponse = z.object({
  status: z.enum(['paid', 'pending', 'failed']),
  checkoutId: z.uuid().nullable(),
  reference: z.string(),
  /** Set when the payment went through but the order could not be kept (an item sold out). The buyer is being refunded in full. */
  reason: z.enum(['out_of_stock']).optional(),
});
