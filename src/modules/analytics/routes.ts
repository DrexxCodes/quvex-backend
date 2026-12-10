import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import { errorResponse, overviewQuery, overviewResponse } from './schema.js';
import { analyticsService } from './service.js';

/** Seller dashboard numbers. Read only, so suspended sellers can use it too (requireSeller only turns banned ones away). */
export default async function analyticsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/seller/analytics/overview', {
    preValidation: app.requireSeller(),
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      tags: ['analytics'],
      summary: 'Dashboard totals, daily series, order statuses, category share and top products for a Lagos day range (default last 30 days), with the previous period for comparison',
      security: [{ bearerAuth: [] }],
      querystring: overviewQuery,
      response: { 200: overviewResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse },
    },
    handler: async (req) => {
      if (!req.auth) throw unauthorized();
      if (!req.auth.business) throw forbidden('A business profile is required');
      return analyticsService.overview(req.auth.business.id, req.query);
    },
  });
}
