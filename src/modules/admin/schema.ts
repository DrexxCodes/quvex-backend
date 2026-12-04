import { z } from 'zod';
import { settingsSchema } from '../settings/schema.js';

export const summaryResponse = z.object({
  pendingProducts: z.number().int(),
  paystack: z.object({ configured: z.boolean(), mode: z.enum(['test', 'live']).nullable() }),
  settings: settingsSchema,
});
