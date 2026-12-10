import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import { decisionResponse, errorResponse, idParams, queueQuery, queueResponse, rejectBody, reviewResponse } from './schema.js';
import { lodgesService } from './service.js';

/** The lodge approval queue (used when the admin turns on "review lodges before they go live"). Admin only. */
export default async function adminLodgesRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['admin-approvals'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };
  const actor = (req: { auth: { userId: string; email: string } | null }) => {
    if (!req.auth) throw unauthorized();
    return { id: req.auth.userId, email: req.auth.email };
  };

  r.get('/admin/approvals/lodges', { ...base, schema: { ...doc('Lodges waiting for review, oldest first'), querystring: queueQuery, response: { 200: queueResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => lodgesService.queue(req.query) });
  r.get('/admin/approvals/lodges/:id', { ...base, schema: { ...doc('One lodge with photos and its agent, for review'), params: idParams, response: { 200: reviewResponse, ...fail } }, handler: async (req) => lodgesService.review(req.params.id) });
  r.post('/admin/approvals/lodges/:id/approve', { ...base, schema: { ...doc('Approve: the lodge goes live'), params: idParams, response: { 200: decisionResponse, ...fail } }, handler: async (req) => lodgesService.decide(req.params.id, { kind: 'approve' }, actor(req)) });
  r.post('/admin/approvals/lodges/:id/reject', { ...base, schema: { ...doc('Reject with a reason the agent sees'), params: idParams, body: rejectBody, response: { 200: decisionResponse, ...fail } }, handler: async (req) => lodgesService.decide(req.params.id, { kind: 'reject', reason: req.body.reason }, actor(req)) });
}
