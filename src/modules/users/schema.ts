import { z } from 'zod';

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});

export const lookupQuery = z.object({ email: z.string().trim().toLowerCase().pipe(z.email()) });
export const idParams = z.object({ id: z.uuid() });
export const withdrawalsQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10), cursor: z.string().max(400).optional() });
export const disableBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

const profile = z.object({
  id: z.uuid(), email: z.string(), fullName: z.string().nullable(), phone: z.string().nullable(), role: z.enum(['user', 'seller', 'admin']), badge: z.string().nullable(), location: z.string().nullable(),
  joinedAt: z.string(), emailConfirmedAt: z.string().nullable(), lastSignInAt: z.string().nullable(), signInMethods: z.array(z.string()), ordersPlaced: z.number().int(),
  disabledAt: z.string().nullable(), disabledReason: z.string().nullable(),
  admin: z.object({ isSuper: z.boolean(), active: z.boolean(), scopes: z.number().int() }).nullable(),
});
const referral = z.object({ code: z.string().nullable(), codeUses: z.number().int(), allTime: z.number().int(), referredBy: z.object({ email: z.string(), counted: z.boolean() }).nullable() });
const store = z.object({
  id: z.uuid(), storeName: z.string(), username: z.string(), kind: z.string(), status: z.string(), statusReason: z.string().nullable(), suspendedUntil: z.string().nullable(), contactPhone: z.string(),
  createdAt: z.string(), products: z.number().int(), ordersReceived: z.number().int(), withdrawals: z.number().int(), paidOutKobo: z.number(),
});
const withdrawal = z.object({
  id: z.uuid(), saleDay: z.string(), amountKobo: z.number(), feeKobo: z.number(), payoutKobo: z.number(), status: z.string(), bankName: z.string(), accountLast4: z.string(),
  failureReason: z.string().nullable(), createdAt: z.string(), completedAt: z.string().nullable(),
});
export const withdrawalPage = z.object({ items: z.array(withdrawal), nextCursor: z.string().nullable() });
const device = z.object({ id: z.string(), platform: z.string(), userAgent: z.string().nullable(), role: z.string(), isStaff: z.boolean(), lastSeenAt: z.string().nullable(), tokenTail: z.string() });

export const detailResponse = z.object({ profile, referral, store: store.nullable(), withdrawals: withdrawalPage, devices: z.array(device).nullable() });
export const disableResponse = z.object({ ok: z.literal(true), disabledAt: z.string().nullable(), signInBlocked: z.boolean() });
export const resetResponse = z.object({ ok: z.literal(true) });
