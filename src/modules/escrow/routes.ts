import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { adminListQuery, adminPageResponse, checkoutBody, checkoutResponse, disputeBody, errorResponse, idParams, listQuery, noteBody, pageResponse, resolveBody, sellerListQuery, sellerPageResponse, verifyBody, verifyResponse, viewResponse } from './schema.js';
import { escrowService } from './service.js';

/**
 * Lodge purchases in escrow. A student must be signed in to buy (guests get 401). Everything about ONE booking lives under /escrows/:id and
 * answers by who is asking: the student, the agent of that lodge, or an admin. Anyone else gets 404, never 403, so ids cannot be probed.
 */
export default async function escrowRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const limit = { rateLimit: { max: 120, timeWindow: '1 minute' } };
  const write = { rateLimit: { max: 30, timeWindow: '1 minute' } };
  const authed = { preValidation: app.requireAuth };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const admin = (req: { auth: AuthContext | null }) => {
    const a = me(req);
    return { id: a.userId, email: a.email };
  };

  r.post('/lodges/checkout', {
    ...authed, config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['escrow'], summary: 'Start paying for a lodge. Account required. Holds the lodge for a few minutes and returns the Paystack page. Same idempotency key returns the same page', ...secured, body: checkoutBody, response: { 200: checkoutResponse, ...fail, 409: errorResponse, 422: errorResponse, 502: errorResponse, 503: errorResponse } },
    handler: async (req) => escrowService.start(me(req), req.body),
  });

  r.post('/lodges/checkout/verify', {
    ...authed, config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { tags: ['escrow'], summary: 'Ask Paystack where a lodge payment stands (the return page calls this; the webhook does the same work). Safe to repeat', ...secured, body: verifyBody, response: { 200: verifyResponse, ...fail, 502: errorResponse, 503: errorResponse } },
    handler: async (req) => escrowService.verify(me(req).userId, req.body.reference),
  });

  r.get('/escrows', {
    ...authed, config: limit,
    schema: { tags: ['escrow'], summary: 'My lodge bookings, newest first', ...secured, querystring: listQuery, response: { 200: pageResponse, ...fail } },
    handler: async (req) => escrowService.listMine(me(req).userId, req.query.limit, req.query.cursor),
  });

  r.get('/escrows/:id', {
    ...authed, config: limit,
    schema: { tags: ['escrow'], summary: 'One booking with its timeline and dispute, as seen by the student, the agent or an admin', ...secured, params: idParams, response: { 200: viewResponse, ...fail } },
    handler: async (req) => ({ booking: await escrowService.view(me(req), req.params.id) }),
  });

  r.post('/escrows/:id/confirm', {
    ...authed, config: write,
    schema: { tags: ['escrow'], summary: 'Confirm I got value: releases the held money to the agent. Student only', ...secured, params: idParams, response: { 200: viewResponse, ...fail, 409: errorResponse } },
    handler: async (req) => ({ booking: await escrowService.confirm(me(req), req.params.id) }),
  });

  r.post('/escrows/:id/dispute', {
    ...authed, config: write,
    schema: { tags: ['escrow'], summary: 'Open a dispute while the money is held. The student or the agent. Freezes the money until an admin decides', ...secured, params: idParams, body: disputeBody, response: { 200: viewResponse, ...fail, 409: errorResponse } },
    handler: async (req) => ({ booking: await escrowService.openDispute(me(req), req.params.id, req.body) }),
  });

  r.post('/escrows/:id/dispute/notes', {
    ...authed, config: write,
    schema: { tags: ['escrow'], summary: 'Add a note and photos to the open dispute. Both sides and the admin', ...secured, params: idParams, body: noteBody, response: { 200: viewResponse, ...fail, 409: errorResponse } },
    handler: async (req) => ({ booking: await escrowService.addNote(me(req), req.params.id, req.body) }),
  });

  r.post('/escrows/:id/dispute/withdraw', {
    ...authed, config: write,
    schema: { tags: ['escrow'], summary: 'Take back a dispute you opened. The money is held again', ...secured, params: idParams, response: { 200: viewResponse, ...fail, 409: errorResponse } },
    handler: async (req) => ({ booking: await escrowService.withdrawDispute(me(req), req.params.id) }),
  });

  r.get('/seller/escrows', {
    preValidation: app.requireSeller(), config: limit,
    schema: { tags: ['seller-escrow'], summary: 'Bookings for my lodges: status tab, counts, keyset pages', ...secured, querystring: sellerListQuery, response: { 200: sellerPageResponse, ...fail } },
    handler: async (req) => {
      const business = me(req).business;
      if (!business) throw forbidden('A business profile is required');
      return escrowService.listForSeller(business.id, req.query);
    },
  });

  r.get('/admin/escrows', {
    preValidation: app.requireRole('admin'), config: limit,
    schema: { tags: ['admin-escrow'], summary: 'Escrow centre queues: disputed, held, refunds to send, history', ...secured, querystring: adminListQuery, response: { 200: adminPageResponse, ...fail } },
    handler: async (req) => escrowService.listAdmin(req.query.queue, req.query.q, req.query.limit, req.query.cursor),
  });

  r.post('/admin/escrows/:id/resolve', {
    preValidation: app.requireRole('admin'), config: write,
    schema: { tags: ['admin-escrow'], summary: 'Decide an open dispute: release to the agent, partial refund, or full refund. The refund is sent through Paystack', ...secured, params: idParams, body: resolveBody, response: { 200: viewResponse, ...fail, 409: errorResponse, 422: errorResponse } },
    handler: async (req) => ({ booking: await escrowService.resolve(admin(req), req.params.id, { outcome: req.body.outcome, refundKobo: req.body.refundKobo, note: req.body.note }) }),
  });

  r.post('/admin/escrows/:id/retry-refund', {
    preValidation: app.requireRole('admin'), config: write,
    schema: { tags: ['admin-escrow'], summary: 'Send a buyer refund that failed or never left', ...secured, params: idParams, response: { 200: viewResponse, ...fail, 409: errorResponse } },
    handler: async (req) => ({ booking: await escrowService.retryRefund(admin(req), req.params.id) }),
  });
}
