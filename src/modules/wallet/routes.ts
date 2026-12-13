import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import {
  accountsResponse, banksResponse, calendarResponse, changePinBody, dayParams, dayResponse, errorResponse, feeModeBody, feePreviewQuery, feePreviewResponse, idParams,
  listQuery, monthQuery, okResponse, pinCheckBody, pinCheckResponse, questionsResponse, resetConfirmBody, resetRequestBody, resolveBody, resolveResponse, setupBody,
  summaryResponse, withdrawBody, withdrawalListResponse, withdrawalResponse,
} from './schema.js';
import { pinRepository } from './pin.repository.js';
import { pinService } from './pin.service.js';
import { walletService } from './service.js';

/** The seller's wallet: calendar, day sheet, bank accounts, PIN and security questions, withdrawals. Suspended sellers can read everything; only withdrawing is refused. */
export default async function walletRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const read = { preValidation: app.requireSeller(), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  // PIN guesses and withdrawals are rate limited per client on top of the server-side lockout
  const sensitive = { preValidation: app.requireSeller(), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['wallet'], summary, ...secured });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse, 422: errorResponse, 423: errorResponse, 429: errorResponse, 502: errorResponse, 503: errorResponse };
  const me = (req: { auth: { userId: string; email: string; business: { id: string } | null } | null }) => {
    if (!req.auth) throw unauthorized();
    if (!req.auth.business) throw forbidden('A business profile is required');
    return { auth: req.auth, actor: { id: req.auth.userId, email: req.auth.email }, businessId: req.auth.business.id };
  };

  r.get('/wallet/summary', { ...read, schema: { ...doc('Balances, hold period, fee mode and PIN status'), response: { 200: summaryResponse, ...fail } }, handler: async (req) => walletService.summary(req.auth!) });
  r.get('/wallet/calendar', { ...read, schema: { ...doc('One month of sale days with totals and states. One request per month'), querystring: monthQuery, response: { 200: calendarResponse, ...fail } }, handler: async (req) => walletService.calendar(req.auth!, req.query.month) });
  r.get('/wallet/days/:day', { ...read, schema: { ...doc('One sale day: totals, orders, earlier withdrawals, payout fee and why it cannot be withdrawn'), params: dayParams, response: { 200: dayResponse, ...fail } }, handler: async (req) => walletService.day(req.auth!, req.params.day) });
  r.get('/wallet/withdrawals', { ...read, schema: { ...doc('My withdrawals, newest first'), querystring: listQuery, response: { 200: withdrawalListResponse, ...fail } }, handler: async (req) => walletService.history(req.auth!, req.query.limit, req.query.cursor) });

  r.get('/wallet/fee-preview', { ...read, schema: { ...doc('What a sale at this price earns in each fee mode'), querystring: feePreviewQuery, response: { 200: feePreviewResponse, ...fail } }, handler: async (req) => walletService.feePreview(req.auth!, req.query.priceKobo) });
  r.patch('/wallet/fee-mode', { ...read, schema: { ...doc('Choose who carries the platform fee on future orders'), body: feeModeBody, response: { 200: feeModeBody, ...fail } }, handler: async (req) => walletService.setFeeMode(req.auth!, req.body.feeMode) });

  r.get('/wallet/banks', { ...read, schema: { ...doc('Nigerian banks (cached 24 hours)'), response: { 200: banksResponse, ...fail } }, handler: async () => walletService.banks() });
  r.get('/wallet/accounts', { ...read, schema: { ...doc('Saved bank accounts (numbers masked)'), response: { 200: accountsResponse, ...fail } }, handler: async (req) => walletService.accounts(req.auth!) });
  r.delete('/wallet/accounts/:id', {
    ...read, schema: { ...doc('Forget a saved bank account'), params: idParams, response: { 200: okResponse, ...fail } },
    handler: async (req) => { await walletService.removeAccount(req.auth!, req.params.id); return { ok: true as const }; },
  });
  r.post('/wallet/accounts/resolve', { ...sensitive, schema: { ...doc('Check an account with Paystack and get a 30 minute proof for withdrawing to it'), body: resolveBody, response: { 200: resolveResponse, ...fail } }, handler: async (req) => walletService.resolveAccount(req.auth!, req.body) });

  // ---- security
  r.get('/wallet/security/questions', { ...read, schema: { ...doc('Questions to choose from'), response: { 200: questionsResponse, ...fail } }, handler: async () => ({ questions: await pinRepository.activeQuestions() }) });
  r.post('/wallet/security/setup', {
    ...sensitive, schema: { ...doc('First time: set the PIN and answer 3 security questions'), body: setupBody, response: { 200: okResponse, ...fail } },
    handler: async (req) => { const m = me(req); await pinService.setup(m.businessId, m.actor, req.body); return { ok: true as const }; },
  });
  r.post('/wallet/security/pin/change', {
    ...sensitive, schema: { ...doc('Change the PIN (needs the old one)'), body: changePinBody, response: { 200: okResponse, ...fail } },
    handler: async (req) => { const m = me(req); await pinService.change(m.businessId, m.actor, req.body.oldPin, req.body.newPin); return { ok: true as const }; },
  });
  r.post('/wallet/security/reset/request', {
    ...sensitive, schema: { ...doc('Forgot PIN, step 1: answer the 3 questions to get a reset link as a notification'), body: resetRequestBody, response: { 200: okResponse, ...fail } },
    handler: async (req) => { const m = me(req); await pinService.requestReset(m.businessId, m.actor, req.body.answers); return { ok: true as const }; },
  });
  // The link is opened in the seller's own session. The token is the proof, and it only works for the signed-in seller's own store.
  r.post('/wallet/security/reset/confirm', {
    ...sensitive, schema: { ...doc('Forgot PIN, step 2: the notification token plus a new PIN'), body: resetConfirmBody, response: { 200: okResponse, ...fail } },
    handler: async (req) => { const m = me(req); await pinService.confirmReset(m.businessId, req.body.token, req.body.newPin); return { ok: true as const }; },
  });

  // ---- withdraw
  r.post('/wallet/withdrawals/pin-check', { ...sensitive, schema: { ...doc('Check the PIN and get a one-time confirmation for this withdrawal'), body: pinCheckBody, response: { 200: pinCheckResponse, ...fail } }, handler: async (req) => walletService.confirmPin(req.auth!, req.body) });
  r.post('/wallet/withdrawals', {
    ...sensitive, schema: { ...doc('Withdraw one sale day. The same idempotencyKey always gives the same result'), body: withdrawBody, response: { 200: withdrawalResponse, ...fail } },
    handler: async (req) => walletService.withdraw(req.auth!, req.log, req.body),
  });
}
