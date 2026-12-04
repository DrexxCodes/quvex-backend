import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { adminProductsController as c } from './admin.controller.js';
import { decisionResponse, queueQuery, queueResponse, rejectBody, reviewResponse } from './admin.schema.js';
import { errorResponse, idParams } from './schema.js';

/** The product approval queue. Admin only (guest 401, other roles 403). */
export default async function adminProductsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['admin-approvals'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };

  r.get('/admin/approvals/products', {
    ...base,
    schema: { ...doc('Products waiting for review, oldest first, with the total waiting'), querystring: queueQuery, response: { 200: queueResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.queue,
  });

  r.get('/admin/approvals/products/:id', {
    ...base,
    schema: { ...doc('One product with media, variations and its store, for review'), params: idParams, response: { 200: reviewResponse, ...fail } },
    handler: c.detail,
  });

  r.post('/admin/approvals/products/:id/approve', {
    ...base,
    schema: { ...doc('Approve: the product goes live (sold out when tracked stock is zero)'), params: idParams, response: { 200: decisionResponse, ...fail } },
    handler: c.approve,
  });

  r.post('/admin/approvals/products/:id/reject', {
    ...base,
    schema: { ...doc('Reject with a reason the seller sees'), params: idParams, body: rejectBody, response: { 200: decisionResponse, ...fail } },
    handler: c.reject,
  });
}
