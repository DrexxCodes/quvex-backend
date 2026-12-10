import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { alumniBody, decisionResponse, deletedResponse, errorResponse, idParams, meResponse, queueQuery, queueResponse, rejectBody, reviewResponse, submitBody, summaryResponse } from './schema.js';
import { verificationService } from './service.js';

/** Verified Student, Verified Merchant, Verified Lodge Agent and Alumni / NYSC. Photos live in a private bucket; the admin queue sees them through short links. */
export default async function verificationRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const admin = (req: { auth: AuthContext | null }) => ({ id: me(req).userId, email: me(req).email });
  const user = { preValidation: app.requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  const adm = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };

  r.get('/verification/me', { ...user, schema: { tags: ['verification'], summary: 'My badge, my latest request, and what I can do next', ...secured, response: { 200: meResponse, 401: errorResponse } }, handler: async (req) => verificationService.me(me(req).userId) });

  r.post('/verification', {
    ...user, config: { rateLimit: { max: 6, timeWindow: '1 hour' } },
    schema: { tags: ['verification'], summary: 'Apply for a badge. The photos are already in my folder of the private bucket; the selfie must have been taken with the camera', ...secured, body: submitBody, response: { 201: summaryResponse, ...fail, 422: errorResponse } },
    handler: async (req, reply) => reply.code(201).send({ verification: await verificationService.submit(me(req).userId, req.body) }),
  });

  r.delete('/verification/documents', { ...user, schema: { tags: ['verification'], summary: 'Delete my ID photos after a decision (NDPR). Only the decision and the badge stay', ...secured, response: { 200: deletedResponse, 401: errorResponse } }, handler: async (req) => verificationService.deleteMyDocs(me(req).userId) });

  r.post('/verification/alumni', { ...user, schema: { tags: ['verification'], summary: 'Verified Student to Alumni / NYSC Corper, with a new home location', ...secured, body: alumniBody, response: { 200: meResponse, ...fail } }, handler: async (req) => verificationService.upgradeAlumni(me(req).userId, req.body.locationId) });

  r.get('/admin/verifications', { ...adm, schema: { tags: ['admin-verification'], summary: 'Requests by status, oldest first for pending', ...secured, querystring: queueQuery, response: { 200: queueResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => verificationService.queue(req.query.status, req.query.limit, req.query.cursor) });
  r.get('/admin/verifications/:id', { ...adm, schema: { tags: ['admin-verification'], summary: 'One request with signed photo links (about 5 minutes)', ...secured, params: idParams, response: { 200: reviewResponse, ...fail, 502: errorResponse } }, handler: async (req) => ({ verification: await verificationService.review(req.params.id, req.log) }) });
  r.post('/admin/verifications/:id/approve', { ...adm, schema: { tags: ['admin-verification'], summary: 'Approve: badge on the person and their store; a waiting store goes live', ...secured, params: idParams, response: { 200: decisionResponse, ...fail } }, handler: async (req) => verificationService.decide(req.params.id, true, admin(req), null) });
  r.post('/admin/verifications/:id/reject', { ...adm, schema: { tags: ['admin-verification'], summary: 'Reject with a reason the person sees; they can resubmit', ...secured, params: idParams, body: rejectBody, response: { 200: decisionResponse, ...fail } }, handler: async (req) => verificationService.decide(req.params.id, false, admin(req), req.body.reason) });
  r.post('/admin/verifications/:id/delete-documents', { ...adm, schema: { tags: ['admin-verification'], summary: 'Delete the photos of a decided request now', ...secured, params: idParams, response: { 200: deletedResponse, ...fail } }, handler: async (req) => verificationService.adminDeleteDocs(req.params.id) });
}
