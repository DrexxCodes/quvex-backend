import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, tokenQuery } from '../orders/schema.js';
import { accessOf } from '../orders/routes.js';
import {
  adminDecisionBody, adminDirectBody, adminListQuery, adminRefundListResponse, adminRefundResponse, errorResponse, escalateBody, refundBody, refundResponse, sellerDecisionBody,
} from './schema.js';
import { refundsService } from './service.js';

export default async function refundsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const limit = { rateLimit: { max: 60, timeWindow: '1 minute' } };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse, 422: errorResponse, 502: errorResponse, 503: errorResponse };
  const actor = (req: { auth: { userId: string; email: string } | null }) => ({ id: req.auth!.userId, email: req.auth!.email });

  r.post('/orders/:id/refunds', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['refunds'], summary: 'Ask for a refund of some items of an order (inside the refund window). Guests use the order link token', params: idParams, querystring: tokenQuery, body: refundBody, response: { 200: refundResponse, ...fail } },
    handler: async (req) => ({ refund: await refundsService.request(accessOf(req, req.query.token), req.params.id, req.body) }),
  });

  r.post('/refunds/:id/escalate', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['refunds'], summary: 'Take a rejected (or unanswered) refund to Quvex admin', params: idParams, querystring: tokenQuery, body: escalateBody, response: { 200: refundResponse, ...fail } },
    handler: async (req) => ({ refund: await refundsService.escalate(accessOf(req, req.query.token), req.params.id, req.body.note ?? null) }),
  });

  r.post('/seller/refunds/:id/decision', {
    preValidation: app.requireSeller(), config: limit,
    schema: { tags: ['seller-orders'], summary: 'Approve (money goes back to the buyer through Paystack) or reject with a reason the buyer sees', ...secured, params: idParams, body: sellerDecisionBody, response: { 200: refundResponse, ...fail } },
    handler: async (req) => ({ refund: await refundsService.sellerDecide(req.auth!.business!.id, actor(req), req.params.id, req.body) }),
  });

  r.get('/admin/refunds', {
    preValidation: app.requireRole('admin'), config: limit,
    schema: { tags: ['admin-refunds'], summary: 'Refund queue: needs_decision (escalated or failed), open, history', ...secured, querystring: adminListQuery, response: { 200: adminRefundListResponse, ...fail } },
    handler: async (req) => refundsService.listAdmin(req.query.queue, req.query.limit, req.query.cursor),
  });

  r.post('/admin/refunds/:id/decision', {
    preValidation: app.requireRole('admin'), config: limit,
    schema: { tags: ['admin-refunds'], summary: 'Approve (also retries a failed refund) or reject. Audited', ...secured, params: idParams, body: adminDecisionBody, response: { 200: adminRefundResponse, ...fail } },
    handler: async (req) => ({ refund: await refundsService.adminDecide(actor(req), req.params.id, req.body) }),
  });

  r.post('/admin/orders/:id/refund', {
    preValidation: app.requireRole('admin'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { tags: ['admin-refunds'], summary: 'Refund an order directly: chosen items, or everything left. Not held to the refund window. Audited', ...secured, params: idParams, body: adminDirectBody, response: { 200: adminRefundResponse, ...fail } },
    handler: async (req) => ({ refund: await refundsService.adminDirect(actor(req), req.params.id, req.body) }),
  });
}
