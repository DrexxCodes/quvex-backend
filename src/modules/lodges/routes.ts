import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import type { SellerContext } from '../products/types.js';
import { contactBody, contactResponse, browseQuery, browseResponse, detailResponse, errorResponse, idParams, lodgeBody, lodgeResponse, okResponse, sellerListQuery, sellerListResponse, slugParams, statusBody } from './schema.js';
import { lodgesService } from './service.js';

function seller(req: FastifyRequest): SellerContext {
  if (!req.auth) throw unauthorized();
  if (!req.auth.business) throw forbidden('A business profile is required');
  return { userId: req.auth.userId, businessId: req.auth.business.id };
}

/** Public lodge browse and page, plus the agent's own listings under /seller/lodges. */
export default async function lodgesRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = { preValidation: app.requireSeller() };
  const write = { ...base, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['seller-lodges'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse };

  r.get('/catalog/lodges', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['lodges'], summary: 'Live lodges: keyword, state, campus, zone, room type, price range, sort new/price, keyset pages of 20', querystring: browseQuery, response: { 200: browseResponse, 400: errorResponse } },
    handler: async (req, reply) => {
      reply.header('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
      return lodgesService.browse(req.query);
    },
  });

  r.get('/catalog/lodges/:slug', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['lodges'], summary: 'One lodge for its page, with the price the student pays and whether it can be bought now', params: slugParams, response: { 200: detailResponse, 404: errorResponse } },
    handler: async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { lodge: await lodgesService.detail(req.params.slug, req.auth?.userId ?? null) };
    },
  });

  r.post('/catalog/lodges/:id/contact', {
    preValidation: app.requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { tags: ['lodges'], summary: 'The agent\'s phone and WhatsApp with the message written, after the student ticks the agreement. Signed in, logged', security: [{ bearerAuth: [] }], params: idParams, body: contactBody, response: { 200: contactResponse, 400: errorResponse, 401: errorResponse, 404: errorResponse } },
    handler: async (req) => {
      if (!req.auth) throw unauthorized();
      return lodgesService.contact(req.auth.userId, req.params.id);
    },
  });

  r.get('/seller/lodges', { ...base, schema: { ...doc('My lodges: status tabs, search, counts per status, cursor pages'), querystring: sellerListQuery, response: { 200: sellerListResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => lodgesService.list(seller(req), req.query) });

  r.post('/seller/lodges', {
    ...write,
    schema: { ...doc('Create a draft. Every field is optional, so a half filled form can be saved'), body: lodgeBody, response: { 201: lodgeResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse, 409: errorResponse } },
    handler: async (req, reply) => reply.code(201).send({ lodge: await lodgesService.create(seller(req), req.body, req.log) }),
  });

  r.get('/seller/lodges/:id', { ...base, schema: { ...doc('One of my lodges with photos and what is still missing to publish'), params: idParams, response: { 200: lodgeResponse, ...fail } }, handler: async (req) => ({ lodge: await lodgesService.get(seller(req), req.params.id) }) });

  r.put('/seller/lodges/:id', {
    ...write,
    schema: { ...doc('Save the whole lodge. A live lodge must stay complete (422 otherwise)'), params: idParams, body: lodgeBody, response: { 200: lodgeResponse, ...fail, 409: errorResponse, 422: errorResponse } },
    handler: async (req) => ({ lodge: await lodgesService.update(seller(req), req.params.id, req.body, req.log) }),
  });

  r.delete('/seller/lodges/:id', {
    ...write,
    schema: { ...doc('Delete a draft or rejected lodge (live ones are archived instead)'), params: idParams, response: { 200: okResponse, ...fail, 409: errorResponse } },
    handler: async (req) => {
      await lodgesService.remove(seller(req), req.params.id, req.log);
      return { ok: true as const };
    },
  });

  r.post('/seller/lodges/:id/status', {
    ...write,
    schema: { ...doc('publish, pause, mark_rented, relist, renew (free), archive or restore'), params: idParams, body: statusBody, response: { 200: lodgeResponse, ...fail, 409: errorResponse, 422: errorResponse } },
    handler: async (req) => ({ lodge: await lodgesService.changeStatus(seller(req), req.params.id, req.body.action) }),
  });
}
