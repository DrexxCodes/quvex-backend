import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { unauthorized } from '../../lib/errors.js';
import type { BuyerAccess } from './access.js';
import { errorResponse, idParams, listQuery, orderListResponse, orderResponse, sellerListResponse, sellerListQuery, sellerStatusBody, tokenQuery, trackResponse } from './schema.js';
import { ordersService } from './service.js';

/** A buyer is an account, or anyone holding the signed order link (header or ?token=). */
export function accessOf(req: FastifyRequest, queryToken?: string): BuyerAccess {
  const header = req.headers['x-order-token'];
  return { auth: req.auth, token: (typeof header === 'string' ? header : undefined) ?? queryToken };
}

export default async function ordersRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const limit = { rateLimit: { max: 120, timeWindow: '1 minute' } };
  const seller = { preValidation: app.requireSeller(), config: limit };
  const fail = { 401: errorResponse, 403: errorResponse, 404: errorResponse };

  r.get('/orders', {
    preValidation: app.requireAuth, config: limit,
    schema: { tags: ['orders'], summary: 'My orders, newest first', ...secured, querystring: listQuery, response: { 200: orderListResponse, 401: errorResponse } },
    handler: async (req) => {
      if (!req.auth) throw unauthorized();
      return ordersService.listMine(req.auth.userId, req.query.limit, req.query.cursor);
    },
  });

  r.get('/orders/:id', {
    config: limit,
    schema: { tags: ['orders'], summary: 'One order for its buyer: signed in, or with the order link token (header x-order-token or ?token=)', params: idParams, querystring: tokenQuery, response: { 200: orderResponse, 404: errorResponse } },
    handler: async (req) => ({ order: await ordersService.getForBuyer(accessOf(req, req.query.token), req.params.id) }),
  });

  r.get('/track/:id', {
    config: limit,
    schema: { tags: ['orders'], summary: 'Every order of one checkout, for the link a guest was given. :id is the checkout id', params: idParams, querystring: tokenQuery, response: { 200: trackResponse, 404: errorResponse } },
    handler: async (req) => ({ orders: await ordersService.track(accessOf(req, req.query.token), req.params.id) }),
  });

  r.post('/orders/:id/confirm-received', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { tags: ['orders'], summary: 'The buyer confirms they received the order. Completes it', params: idParams, querystring: tokenQuery, response: { 200: orderResponse, 404: errorResponse, 409: errorResponse } },
    handler: async (req) => ({ order: await ordersService.confirmReceived(accessOf(req, req.query.token), req.params.id) }),
  });

  r.get('/seller/orders', {
    ...seller,
    schema: { tags: ['seller-orders'], summary: 'My store orders: status tab, search by order number or buyer, counts per status, keyset pages', ...secured, querystring: sellerListQuery, response: { 200: sellerListResponse, ...fail } },
    handler: async (req) => ordersService.listForSeller(req.auth!.business!.id, { status: req.query.status, fulfilment: req.query.fulfilment, q: req.query.q, limit: req.query.limit, cursor: req.query.cursor }),
  });

  r.get('/seller/orders/:id', {
    ...seller,
    schema: { tags: ['seller-orders'], summary: 'One store order with items, delivery details, history and refunds', ...secured, params: idParams, response: { 200: orderResponse, ...fail } },
    handler: async (req) => ({ order: await ordersService.getForSeller(req.auth!.business!.id, req.params.id) }),
  });

  r.post('/seller/orders/:id/status', {
    preValidation: app.requireSeller(), config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      tags: ['seller-orders'], summary: 'Move an order one step: process (paid), ship (processing, optional tracking note), deliver (shipped)', ...secured, params: idParams, body: sellerStatusBody,
      response: { 200: orderResponse, ...fail, 409: errorResponse, 422: errorResponse },
    },
    handler: async (req) => ({ order: await ordersService.sellerStep(req.auth!.business!.id, req.auth!.userId, req.params.id, req.body.action, req.body.trackingNote) }),
  });

  r.get('/admin/orders/lookup', {
    preValidation: app.requireRole('admin'), config: limit,
    schema: { tags: ['admin-orders'], summary: 'Find an order by its number (QV-XXXXXXXX), for a direct refund', ...secured, querystring: z.object({ number: z.string().trim().min(4).max(20) }), response: { 200: orderResponse, ...fail } },
    handler: async (req) => ({ order: await ordersService.lookupForAdmin(req.query.number) }),
  });
}
