import { z } from 'zod';
import { DAY_RE, isRealDay } from '../../lib/lagos.js';
import { escrowHeldSchema } from '../escrow/schema.js';
import { errorResponse } from '../settings/schema.js';

export { errorResponse };

const day = z.string().regex(DAY_RE).refine(isRealDay, 'Not a real calendar day');
const kobo = z.number().int();

export const overviewQuery = z.object({ from: day.optional(), to: day.optional() });

const totals = z.object({ grossKobo: kobo, feesKobo: kobo, refundsKobo: kobo, netKobo: kobo, orders: z.number().int(), itemsSold: z.number().int(), averageOrderKobo: kobo });

export const overviewResponse = z.object({
  range: z.object({ from: z.string(), to: z.string(), days: z.number().int() }),
  previousRange: z.object({ from: z.string(), to: z.string() }),
  totals,
  previous: totals,
  series: z.array(z.object({ day: z.string(), grossKobo: kobo, netKobo: kobo, orders: z.number().int() })),
  orderStatus: z.array(z.object({ status: z.string(), count: z.number().int() })),
  categories: z.array(z.object({ name: z.string(), revenueKobo: kobo, share: z.number() })),
  topProducts: z.array(z.object({ productId: z.uuid().nullable(), title: z.string(), coverUrl: z.string().nullable(), units: z.number().int(), revenueKobo: kobo })),
  escrow: escrowHeldSchema,
});
