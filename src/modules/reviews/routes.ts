import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { accessOf } from '../orders/routes.js';
import { reviewsService } from './service.js';
import { adminReviewListResponse, editResponse, errorResponse, idParams, removeBody, removeResponse, reviewBody, reviewListQuery, reviewListResponse, submitResponse, tokenQuery, usernameParams } from './schema.js';

export default async function reviewsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const authed = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const write = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  const fail = { 400: errorResponse, 401: errorResponse, 404: errorResponse, 409: errorResponse, 422: errorResponse };

  // ---- an order: the buyer, signed in or with the order link token
  r.post('/orders/:id/review', {
    ...write,
    schema: { tags: ['reviews'], summary: 'The buyer rates the seller of a delivered order: 1 to 5 stars and an optional review. Once per order. Signed in, or with the order link token', params: idParams, querystring: tokenQuery, body: reviewBody, response: { 200: submitResponse, ...fail } },
    handler: async (req) => reviewsService.submit(accessOf(req, req.query.token), req.params.id, req.body),
  });
  r.patch('/orders/:id/review', {
    ...write,
    schema: { tags: ['reviews'], summary: 'The buyer changes their review while the edit window (an admin setting) is open', params: idParams, querystring: tokenQuery, body: reviewBody, response: { 200: editResponse, ...fail } },
    handler: async (req) => reviewsService.edit(accessOf(req, req.query.token), req.params.id, req.body),
  });

  // ---- a lodge booking: the student, signed in
  r.post('/escrows/:id/review', {
    ...write, preValidation: app.requireAuth,
    schema: { tags: ['reviews'], summary: 'The student rates the agent after the lodge booking is released. Once per booking', ...secured, params: idParams, body: reviewBody, response: { 200: submitResponse, ...fail } },
    handler: async (req) => reviewsService.submitLodge(authed(req), req.params.id, req.body),
  });
  r.patch('/escrows/:id/review', {
    ...write, preValidation: app.requireAuth,
    schema: { tags: ['reviews'], summary: 'The student changes their review of the agent while the edit window is open', ...secured, params: idParams, body: reviewBody, response: { 200: editResponse, ...fail } },
    handler: async (req) => reviewsService.editLodge(authed(req), req.params.id, req.body),
  });

  // ---- the public list
  r.get('/catalog/sellers/:username/reviews', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['catalog'], summary: 'A store\'s reviews, newest first, with its current average and total. Public', params: usernameParams, querystring: reviewListQuery, response: { 200: reviewListResponse, 400: errorResponse, 404: errorResponse } },
    handler: async (req, reply) => {
      void reply.header('cache-control', 'public, max-age=0, s-maxage=10, stale-while-revalidate=30');
      return reviewsService.listForStore(req.params.username, req.query.limit, req.query.cursor);
    },
  });

  // ---- admin
  const adm = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  r.get('/admin/businesses/:id/reviews', {
    ...adm,
    schema: { tags: ['admin-moderation'], summary: 'Every review of a store, removed ones too, with who wrote it and from which order or booking', ...secured, params: idParams, querystring: reviewListQuery, response: { 200: adminReviewListResponse, ...fail } },
    handler: async (req) => reviewsService.listForAdmin(req.params.id, req.query.limit, req.query.cursor),
  });
  r.post('/admin/reviews/:id/remove', {
    ...adm,
    schema: { tags: ['admin-moderation'], summary: 'Remove a review. A reason is required and the reviewer reads it. The seller\'s rating is recalculated and the removal is audited', ...secured, params: idParams, body: removeBody, response: { 200: removeResponse, ...fail } },
    handler: async (req) => {
      const a = authed(req);
      return reviewsService.remove({ id: a.userId, email: a.email ?? null }, req.params.id, req.body.reason);
    },
  });
}
