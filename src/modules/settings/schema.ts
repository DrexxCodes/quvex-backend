import { z } from 'zod';
import { settingsSchema, settingsShape } from './registry.js';

export { settingsSchema } from './registry.js';

export const publicSettingsSchema = z.object({
  approvalRequiredProducts: settingsShape.approvalRequiredProducts,
  approvalRequiredLodges: settingsShape.approvalRequiredLodges,
  uploadPaymentEnabled: settingsShape.uploadPaymentEnabled,
  uploadPaymentAmountKobo: settingsShape.uploadPaymentAmountKobo,
});

/** Any subset of settings. Unknown names are rejected, so a typo never silently does nothing. */
export const updateSettingsBody = settingsSchema
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const settingsResponse = z.object({ settings: settingsSchema });
export const publicSettingsResponse = z.object({ settings: publicSettingsSchema });

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});
