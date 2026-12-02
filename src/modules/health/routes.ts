import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { healthController } from './controller.js';
import { healthResponse, readyResponse } from './schema.js';

export default async function healthRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/health', {
    schema: { tags: ['system'], summary: 'Liveness probe', response: { 200: healthResponse } },
    handler: healthController.live,
  });

  r.get('/health/ready', {
    schema: {
      tags: ['system'],
      summary: 'Readiness probe (checks the database)',
      response: { 200: readyResponse, 503: readyResponse },
    },
    handler: healthController.ready,
  });
}
