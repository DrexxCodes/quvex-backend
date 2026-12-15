import { z } from 'zod';
import { settingsSchema } from '../settings/schema.js';

export const summaryResponse = z.object({
  pendingProducts: z.number().int(),
  /** Refunds waiting for an admin: escalated by the buyer, or failed to start. */
  escalatedRefunds: z.number().int(),
  /** Lodges waiting for review, disputes waiting for a decision, and money currently held in escrow (count of bookings). */
  pendingLodges: z.number().int(),
  openDisputes: z.number().int(),
  heldEscrows: z.number().int(),
  /** What buyers paid that Quvex is holding right now: waiting for release, and frozen by a dispute. */
  escrowHeldKobo: z.number().int(),
  escrowDisputedKobo: z.number().int(),
  /** ID checks waiting for an admin, and roommate posts waiting for review. */
  pendingVerifications: z.number().int(),
  pendingRoommates: z.number().int(),
  /** Reports waiting for an admin, and stores currently suspended or banned. */
  openReports: z.number().int(),
  suspendedBusinesses: z.number().int(),
  paystack: z.object({ configured: z.boolean(), mode: z.enum(['test', 'live']).nullable() }),
  settings: settingsSchema,
});
