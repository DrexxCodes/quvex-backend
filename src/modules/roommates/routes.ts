import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { actionBody, browseQuery, browseResponse, contactResponse, errorResponse, idParams, mineListResponse, mineResponse, okResponse, postBody, postResponse, queueQuery, queueResponse, refParams, rejectBody, reportBody, reviewResponse } from './schema.js';
import { roommatesService } from './service.js';

/** Roommate Finder: a public feed, posts by Verified Students, contact for signed-in people, reports, and the admin queue. */
export default async function roommatesRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const actor = (req: { auth: AuthContext | null }) => ({ id: me(req).userId, email: me(req).email });
  const user = { preValidation: app.requireAuth, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const adm = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };

  r.get('/roommates', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['roommates'], summary: 'The roommate feed: campus, zone, gender, same-gender matching (lookingAs), rent split range, move-in dates. Keyset pages of 20', querystring: browseQuery, response: { 200: browseResponse, 400: errorResponse } },
    handler: async (req, reply) => {
      reply.header('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
      return roommatesService.browse(req.query);
    },
  });

  // static paths first: /roommates/mine must never be read as a reference
  r.get('/roommates/mine', { ...user, schema: { tags: ['roommates'], summary: 'My posts', ...secured, response: { 200: mineListResponse, 401: errorResponse } }, handler: async (req) => roommatesService.listMine(me(req).userId) });

  r.post('/roommates', {
    ...user, config: { rateLimit: { max: 6, timeWindow: '1 hour' } },
    schema: { tags: ['roommates'], summary: 'Post a shared bedspace. Verified Student only, and only for an apartment that is already paid. Goes live, or waits for review when approvals are on', ...secured, body: postBody, response: { 201: mineResponse, ...fail } },
    handler: async (req, reply) => reply.code(201).send({ post: await roommatesService.create(me(req).userId, req.body) }),
  });

  r.put('/roommates/mine/:id', { ...user, schema: { tags: ['roommates'], summary: 'Edit my post. A rejected post goes back into review', ...secured, params: idParams, body: postBody, response: { 200: mineResponse, ...fail } }, handler: async (req) => ({ post: await roommatesService.update(me(req).userId, req.params.id, req.body, req.log) }) });
  r.post('/roommates/mine/:id/status', { ...user, schema: { tags: ['roommates'], summary: 'renew (free), fill (Mark as Filled) or remove', ...secured, params: idParams, body: actionBody, response: { 200: mineResponse, ...fail } }, handler: async (req) => ({ post: await roommatesService.act(me(req).userId, req.params.id, req.body.action) }) });

  r.get('/roommates/:ref', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['roommates'], summary: 'One post (no phone numbers). Filled and expired posts still open so a shared link can say so', params: refParams, response: { 200: postResponse, 400: errorResponse, 404: errorResponse } },
    handler: async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { post: await roommatesService.byRef(req.params.ref, req.auth?.userId ?? null) };
    },
  });

  r.post('/roommates/:ref/contact', {
    ...user, config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { tags: ['roommates'], summary: 'The poster\'s phone and WhatsApp with the message already written. Signed-in people only, and logged', ...secured, params: refParams, response: { 200: contactResponse, ...fail } },
    handler: async (req) => roommatesService.contact(me(req).userId, req.params.ref),
  });

  r.post('/reports', {
    ...user, config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
    schema: { tags: ['reports'], summary: 'Report a roommate post, lodge, product or seller. One report per person per thing', ...secured, body: reportBody, response: { 201: okResponse, ...fail } },
    handler: async (req, reply) => {
      await roommatesService.report(me(req).userId, req.body);
      return reply.code(201).send({ ok: true as const });
    },
  });

  r.get('/admin/roommates', { ...adm, schema: { tags: ['admin-roommates'], summary: 'Posts by status, oldest first (default: waiting for review)', ...secured, querystring: queueQuery, response: { 200: queueResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => roommatesService.queue(req.query.status, req.query.limit, req.query.cursor) });
  r.get('/admin/roommates/:id', { ...adm, schema: { tags: ['admin-roommates'], summary: 'One post with contact details, for review', ...secured, params: idParams, response: { 200: reviewResponse, ...fail } }, handler: async (req) => roommatesService.review(req.params.id) });
  r.post('/admin/roommates/:id/approve', { ...adm, schema: { tags: ['admin-roommates'], summary: 'Approve: the post goes live', ...secured, params: idParams, response: { 200: okResponse, ...fail } }, handler: async (req) => roommatesService.decide(req.params.id, { kind: 'approve' }, actor(req)) });
  r.post('/admin/roommates/:id/reject', { ...adm, schema: { tags: ['admin-roommates'], summary: 'Reject with a reason the author sees', ...secured, params: idParams, body: rejectBody, response: { 200: okResponse, ...fail } }, handler: async (req) => roommatesService.decide(req.params.id, { kind: 'reject', reason: req.body.reason }, actor(req)) });
}
