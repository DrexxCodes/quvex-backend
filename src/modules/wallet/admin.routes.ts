import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import { walletAdminService as svc } from './admin.service.js';
import {
  adminQuestionsResponse, adminWithdrawalListResponse, adminWithdrawalQuery, adminWithdrawalResponse, errorResponse, freezeBody, freezeListQuery, freezeListResponse, freezeView, idParams,
  ledgerListResponse, ledgerQuery, liftBody, moneySummaryResponse, newQuestionBody, okResponse, patchQuestionBody, rejectBody, sellerSearchQuery, sellerSearchResponse, tiersBody, tiersResponse, unlockBody,
} from './schema.js';

/** Admin side of the money: payout approvals, freezes, fee table, security questions, PIN unlocks and the ledger. */
export default async function walletAdminRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['admin-money'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse, 422: errorResponse, 429: errorResponse, 503: errorResponse };
  const actor = (req: { auth: { userId: string; email: string } | null }) => {
    if (!req.auth) throw unauthorized();
    return { id: req.auth.userId, email: req.auth.email };
  };

  r.get('/admin/money/summary', { ...base, schema: { ...doc('Owed to sellers, what waits for approval, platform income, Paystack balance'), response: { 200: moneySummaryResponse, ...fail } }, handler: async () => svc.summary() });
  r.get('/admin/money/withdrawals', { ...base, schema: { ...doc('Withdrawals by status (open = waiting for approval or on its way)'), querystring: adminWithdrawalQuery, response: { 200: adminWithdrawalListResponse, ...fail } }, handler: async (req) => svc.withdrawals(req.query.status, req.query.limit, req.query.cursor) });
  r.post('/admin/money/withdrawals/:id/approve', { ...base, schema: { ...doc('Approve a withdrawal and start the transfer'), params: idParams, response: { 200: adminWithdrawalResponse, ...fail } }, handler: async (req) => ({ withdrawal: await svc.approve(req.params.id, actor(req), req.log) }) });
  r.post('/admin/money/withdrawals/:id/reject', { ...base, schema: { ...doc('Reject a withdrawal: the day goes back to Withdrawable'), params: idParams, body: rejectBody, response: { 200: adminWithdrawalResponse, ...fail } }, handler: async (req) => ({ withdrawal: await svc.reject(req.params.id, actor(req), req.body.reason) }) });
  r.get('/admin/money/ledger', { ...base, schema: { ...doc('The ledger, newest first'), querystring: ledgerQuery, response: { 200: ledgerListResponse, ...fail } }, handler: async (req) => svc.ledger({ kind: req.query.kind, businessId: req.query.businessId }, req.query.limit, req.query.cursor) });

  r.get('/admin/payouts/freezes', { ...base, schema: { ...doc('Payout freezes'), querystring: freezeListQuery, response: { 200: freezeListResponse, ...fail } }, handler: async (req) => svc.freezes(req.query.state) });
  r.post('/admin/payouts/freezes', { ...base, schema: { ...doc('Freeze one seller day, one day for everyone, or withdrawals on a date range'), body: freezeBody, response: { 200: freezeView, ...fail } }, handler: async (req) => svc.freeze(req.body, actor(req)) });
  r.post('/admin/payouts/freezes/:id/lift', { ...base, schema: { ...doc('Lift a freeze'), params: idParams, body: liftBody, response: { 200: freezeView, ...fail } }, handler: async (req) => svc.lift(req.params.id, req.body.reason, actor(req)) });

  r.get('/admin/payouts/fees', { ...base, schema: { ...doc('Payout fee tiers and the flat override'), response: { 200: tiersResponse, ...fail } }, handler: async () => svc.feeConfig() });
  r.put('/admin/payouts/fees', { ...base, schema: { ...doc('Replace the payout fee table (no gaps or overlaps)'), body: tiersBody, response: { 200: tiersResponse, ...fail } }, handler: async (req) => svc.saveFeeConfig(req.body, actor(req)) });

  r.get('/admin/payouts/questions', { ...base, schema: { ...doc('Security questions, including switched-off ones'), response: { 200: adminQuestionsResponse, ...fail } }, handler: async () => svc.questions() });
  r.post('/admin/payouts/questions', { ...base, schema: { ...doc('Add a security question'), body: newQuestionBody, response: { 200: adminQuestionsResponse, ...fail } }, handler: async (req) => svc.addQuestion(req.body.question, actor(req)) });
  r.patch('/admin/payouts/questions/:id', { ...base, schema: { ...doc('Edit, reorder or switch a question on or off'), params: idParams, body: patchQuestionBody, response: { 200: adminQuestionsResponse, ...fail } }, handler: async (req) => svc.patchQuestion(req.params.id, req.body, actor(req)) });

  r.get('/admin/payouts/sellers', { ...base, schema: { ...doc('Find a seller: balance and PIN lock state'), querystring: sellerSearchQuery, response: { 200: sellerSearchResponse, ...fail } }, handler: async (req) => svc.sellers(req.query.q) });
  r.post('/admin/payouts/sellers/:id/unlock-pin', { ...base, schema: { ...doc('Lift a seller\'s PIN lockout'), params: idParams, body: unlockBody, response: { 200: okResponse, ...fail } }, handler: async (req) => { await svc.unlockPin(req.params.id, req.body.reason, actor(req)); return { ok: true as const }; } });
}
