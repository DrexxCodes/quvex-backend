import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponse } from '../settings/schema.js';
import { adminController as c } from './controller.js';
import { summaryResponse } from './schema.js';

export default async function adminRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get('/admin/summary', {
    preValidation: app.requireRole('admin'),
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { tags: ['admin'], summary: 'Overview numbers: products waiting for review, Paystack status, current settings', security: [{ bearerAuth: [] }], response: { 200: summaryResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.summary,
  });
}
