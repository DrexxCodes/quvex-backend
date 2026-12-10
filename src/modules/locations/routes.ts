import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { adminListResponse, createBody, errorResponse, idParams, listResponse, oneResponse, updateBody } from './schema.js';
import { locationsService } from './service.js';

/** Public picker list and the admin tools to manage the hierarchy (State > Institution > Campus > Zone, plus city hubs). */
export default async function locationsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const admin = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const secured = { security: [{ bearerAuth: [] }] };
  const actor = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return { id: req.auth.userId, email: req.auth.email };
  };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };

  r.get('/locations', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['locations'], summary: 'Every location a student may pick (active, with active parents), as a flat list with parent ids', response: { 200: listResponse } },
    handler: async (_req, reply) => {
      reply.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return { locations: await locationsService.listActive() };
    },
  });

  r.get('/admin/locations', { ...admin, schema: { tags: ['admin-locations'], summary: 'All locations including switched-off ones', ...secured, response: { 200: adminListResponse, 401: errorResponse, 403: errorResponse } }, handler: async () => ({ locations: await locationsService.listAll() }) });
  r.post('/admin/locations', { ...admin, schema: { tags: ['admin-locations'], summary: 'Add a location under the right parent', ...secured, body: createBody, response: { 201: oneResponse, ...fail } }, handler: async (req, reply) => reply.code(201).send({ location: await locationsService.create(actor(req), req.body) }) });
  r.patch('/admin/locations/:id', { ...admin, schema: { tags: ['admin-locations'], summary: 'Rename, reorder, switch on or off (never moved, never deleted)', ...secured, params: idParams, body: updateBody, response: { 200: oneResponse, ...fail } }, handler: async (req) => ({ location: await locationsService.update(actor(req), req.params.id, req.body) }) });
}
