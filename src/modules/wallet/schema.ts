import { z } from 'zod';
import { DAY_RE, MONTH_RE, isRealDay } from '../../lib/lagos.js';
import { escrowHeldSchema } from '../escrow/schema.js';
import { errorResponse } from '../settings/schema.js';

export { errorResponse };

const kobo = z.number().int();
export const dayStr = z.string().regex(DAY_RE).refine(isRealDay, 'Not a real calendar day');
export const monthStr = z.string().regex(MONTH_RE);
const pin = z.string().regex(/^(\d{4}|\d{6})$/, 'The PIN is 4 or 6 digits');
const answer = z.string().trim().min(2).max(100);
const idemKey = z.string().trim().min(8).max(100);

export const idParams = z.object({ id: z.uuid() });
export const dayParams = z.object({ day: dayStr });
export const monthQuery = z.object({ month: monthStr });
export const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });

// ------------------------------------------------------------------------------------------------- views
const block = z.object({ code: z.string(), message: z.string() });
const freezeInfo = z.object({ scope: z.enum(['seller_day', 'global_day', 'payout_date']), reason: z.string(), resumesOn: z.string().nullable() });

export const calendarDay = z.object({
  day: z.string(), orders: z.number().int(), grossKobo: kobo, feesKobo: kobo, refundsKobo: kobo, netKobo: kobo,
  withdrawableKobo: kobo, pendingKobo: kobo, heldKobo: kobo, withdrawnKobo: kobo, owedKobo: kobo, unlocksAt: z.string().nullable(),
  state: z.enum(['withdrawable', 'pending', 'partial', 'withdrawn', 'frozen']).nullable(),
  freeze: freezeInfo.nullable(),
});
export const calendarResponse = z.object({
  month: z.string(),
  days: z.array(calendarDay),
  summary: z.object({ salesKobo: kobo, withdrawableKobo: kobo, pendingKobo: kobo, withdrawnKobo: kobo }),
  /** Whole calendar is view-only when set: a suspended business, a payout-date freeze, or a PIN lock. */
  viewOnly: z.object({ blocked: block.nullable(), payoutDateFreeze: freezeInfo.nullable(), pinLockedUntil: z.string().nullable() }),
});

export const withdrawalView = z.object({
  id: z.uuid(), saleDay: z.string(), amountKobo: kobo, feeKobo: kobo, feePayer: z.enum(['platform', 'seller']), payoutKobo: kobo,
  status: z.enum(['pending_approval', 'processing', 'success', 'failed', 'reversed', 'rejected']),
  bankName: z.string(), accountNumber: z.string(), accountName: z.string(), failureReason: z.string().nullable(), createdAt: z.string(), completedAt: z.string().nullable(),
});
export const adminWithdrawalView = withdrawalView.extend({ businessId: z.uuid(), storeName: z.string(), reference: z.string() });

export const bankAccountView = z.object({ id: z.uuid(), bankCode: z.string(), bankName: z.string(), accountNumber: z.string(), accountName: z.string() });

export const dayResponse = z.object({
  day: z.string(),
  totals: calendarDay,
  orders: z.array(z.object({ orderId: z.uuid(), orderNumber: z.string(), buyerEmail: z.string(), netKobo: kobo, status: z.string(), availableAt: z.string(), withdrawn: z.boolean(), kind: z.enum(['order', 'lodge']) })),
  withdrawals: z.array(withdrawalView),
  payout: z.object({ amountKobo: kobo, feeKobo: kobo, feePayer: z.enum(['platform', 'seller']), receiveKobo: kobo, minimumKobo: kobo }),
  blocked: block.nullable(),
});

export const summaryResponse = z.object({
  balances: z.object({ withdrawableKobo: kobo, pendingKobo: kobo, heldKobo: kobo, withdrawnKobo: kobo, availableKobo: kobo, owedKobo: kobo }),
  /** Lodge money paid but not yet released. Not part of the balances above until it is released. */
  escrow: escrowHeldSchema,
  holdPeriodDays: z.number().int(),
  minWithdrawalKobo: kobo,
  feeMode: z.enum(['absorb', 'pass']),
  security: z.object({
    pinSet: z.boolean(), pinLength: z.number().int().nullable(), questionsSet: z.boolean(),
    pinLockedUntil: z.string().nullable(), resetLockedUntil: z.string().nullable(),
    myQuestions: z.array(z.object({ id: z.uuid(), question: z.string() })),
  }),
  blocked: block.nullable(),
});

const feeBreakdown = z.object({ feeMode: z.enum(['absorb', 'pass']), platformFeeKobo: kobo, serviceFeeKobo: kobo, buyerPaysKobo: kobo, sellerNetKobo: kobo });
export const feePreviewQuery = z.object({ priceKobo: z.coerce.number().int().min(100).max(1_000_000_000_00) });
export const feePreviewResponse = z.object({ current: z.enum(['absorb', 'pass']), absorb: feeBreakdown, pass: feeBreakdown });
export const feeModeBody = z.object({ feeMode: z.enum(['absorb', 'pass']) }).strict();

// ------------------------------------------------------------------------------------------------- seller actions
export const banksResponse = z.object({ banks: z.array(z.object({ name: z.string(), code: z.string() })) });
export const resolveBody = z.object({ bankCode: z.string().regex(/^[0-9A-Za-z]{2,12}$/), accountNumber: z.string().regex(/^\d{10}$/, 'Account numbers have 10 digits') }).strict();
export const resolveResponse = z.object({ accountName: z.string(), bankName: z.string(), validationToken: z.string() });
export const accountsResponse = z.object({ accounts: z.array(bankAccountView) });

export const setupBody = z.object({
  pin,
  questions: z.array(z.object({ questionId: z.uuid(), answer })).length(3),
}).strict().refine((v) => new Set(v.questions.map((q) => q.questionId)).size === 3, { message: 'Pick 3 different questions', path: ['questions'] });
export const changePinBody = z.object({ oldPin: pin, newPin: pin }).strict();
export const resetRequestBody = z.object({ answers: z.array(z.object({ questionId: z.uuid(), answer })).length(3) }).strict();
export const resetConfirmBody = z.object({ token: z.string().min(20).max(200), newPin: pin }).strict();
export const pinCheckBody = z.object({ pin, day: dayStr, idempotencyKey: idemKey }).strict();
export const pinCheckResponse = z.object({ confirmToken: z.string(), expiresInSeconds: z.number().int() });
export const questionsResponse = z.object({ questions: z.array(z.object({ id: z.uuid(), question: z.string() })) });
export const okResponse = z.object({ ok: z.literal(true) });

export const withdrawBody = z.object({
  day: dayStr,
  expectedKobo: z.number().int().min(1),
  idempotencyKey: idemKey,
  validationToken: z.string().min(20).max(1000),
  confirmToken: z.string().min(20).max(1000),
  saveAccount: z.boolean().default(false),
}).strict();
export const withdrawalResponse = z.object({ withdrawal: withdrawalView, replay: z.boolean() });
export const withdrawalListResponse = z.object({ items: z.array(withdrawalView), nextCursor: z.string().nullable() });

// ------------------------------------------------------------------------------------------------- admin
export const freezeView = z.object({
  id: z.uuid(), scope: z.enum(['seller_day', 'global_day', 'payout_date']), businessId: z.uuid().nullable(), storeName: z.string().nullable(),
  day: z.string().nullable(), dateFrom: z.string().nullable(), dateTo: z.string().nullable(), reason: z.string(), createdAt: z.string(),
  liftedAt: z.string().nullable(), liftReason: z.string().nullable(),
});
export const freezeBody = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('seller_day'), businessId: z.uuid(), day: dayStr, reason: z.string().trim().min(3).max(300) }).strict(),
  z.object({ scope: z.literal('global_day'), day: dayStr, reason: z.string().trim().min(3).max(300) }).strict(),
  z.object({ scope: z.literal('payout_date'), dateFrom: dayStr, dateTo: dayStr, reason: z.string().trim().min(3).max(300) }).strict()
    .refine((v) => v.dateTo >= v.dateFrom, { message: 'The end date is before the start date', path: ['dateTo'] }),
]);
export const freezeListQuery = z.object({ state: z.enum(['active', 'lifted', 'all']).default('active') });
export const freezeListResponse = z.object({ items: z.array(freezeView) });
export const liftBody = z.object({ reason: z.string().trim().max(300).optional() }).strict();

export const tiersBody = z.object({
  tiers: z.array(z.object({ minKobo: z.number().int().min(0), maxKobo: z.number().int().min(0).nullable(), feeKobo: z.number().int().min(0).max(100_000_000) })).min(1).max(20),
  flatOverrideKobo: z.number().int().min(0).max(100_000_000).nullable(),
}).strict();
export const tiersResponse = tiersBody;

export const adminQuestion = z.object({ id: z.uuid(), question: z.string(), active: z.boolean(), sortOrder: z.number().int() });
export const adminQuestionsResponse = z.object({ questions: z.array(adminQuestion) });
export const newQuestionBody = z.object({ question: z.string().trim().min(8).max(160) }).strict();
export const patchQuestionBody = z.object({ question: z.string().trim().min(8).max(160).optional(), active: z.boolean().optional(), sortOrder: z.number().int().min(0).max(10_000).optional() }).strict().refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const sellerSearchQuery = z.object({ q: z.string().trim().max(60).default('') });
export const adminSeller = z.object({
  id: z.uuid(), storeName: z.string(), username: z.string(), status: z.string(), balanceKobo: kobo,
  pinSet: z.boolean(), pinLockedUntil: z.string().nullable(), resetLockedUntil: z.string().nullable(),
});
export const sellerSearchResponse = z.object({ items: z.array(adminSeller) });
export const unlockBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

export const adminWithdrawalQuery = listQuery.extend({ status: z.enum(['pending_approval', 'processing', 'success', 'failed', 'reversed', 'rejected', 'open']).default('open') });
export const adminWithdrawalListResponse = z.object({ items: z.array(adminWithdrawalView), nextCursor: z.string().nullable() });
export const rejectBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
export const adminWithdrawalResponse = z.object({ withdrawal: adminWithdrawalView });

export const ledgerQuery = listQuery.extend({ kind: z.string().max(40).optional(), businessId: z.uuid().optional() });
export const ledgerView = z.object({
  id: z.uuid(), kind: z.string(), amountKobo: kobo, storeName: z.string().nullable(), orderNumber: z.string().nullable(), note: z.string().nullable(),
  saleDay: z.string().nullable(), availableAt: z.string(), createdAt: z.string(),
});
export const ledgerListResponse = z.object({ items: z.array(ledgerView), nextCursor: z.string().nullable() });
export const moneySummaryResponse = z.object({
  owedToSellersKobo: kobo, pendingApprovalCount: z.number().int(), pendingApprovalKobo: kobo, processingCount: z.number().int(),
  platformFeesKobo: kobo, uploadFeesKobo: kobo, payoutFeeNetKobo: kobo, paystackBalanceKobo: kobo.nullable(),
});
