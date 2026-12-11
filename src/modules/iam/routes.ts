import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { addMemberBody, errorResponse, iamMeResponse, patchMemberBody, teamListResponse, teamMemberResponse, teamRemoveResponse, userIdParams } from './schema.js';
import { iamService } from './service.js';

/**
 * IAM: what the signed-in admin may do (`/iam/me`, which the admin layout reads to build the menu) and the Teams screen.
 * Access to the /admin/team routes comes from plugins/scopes.ts (see route-scopes.ts).
 */
export default async function iamRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const limit = { rateLimit: { max: 120, timeWindow: '1 minute' } };
  const writeLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  r.get('/iam/me', {
    preValidation: app.requireRole('admin'),
    config: limit,
    schema: { tags: ['iam'], summary: 'My admin access: scopes (all of them for a super admin), whether I am switched on, and the scope catalogue', ...secured, response: { 200: iamMeResponse, 401: errorResponse, 403: errorResponse } },
    handler: async (req) => iamService.me(me(req)),
  });

  r.get('/admin/team', {
    preValidation: app.requireRole('admin'),
    config: limit,
    schema: { tags: ['admin-team'], summary: 'Everyone on the admin team with their scopes', ...secured, response: { 200: teamListResponse, 401: errorResponse, 403: errorResponse } },
    handler: async () => iamService.list(),
  });

  r.post('/admin/team', {
    preValidation: app.requireRole('admin'),
    config: writeLimit,
    schema: { tags: ['admin-team'], summary: 'Make an existing buyer account an admin with these scopes (super admin only)', ...secured, body: addMemberBody, response: { 201: teamMemberResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse } },
    handler: async (req, reply) => reply.code(201).send({ member: await iamService.add(me(req), req.body) }),
  });

  r.patch('/admin/team/:userId', {
    preValidation: app.requireRole('admin'),
    config: writeLimit,
    schema: { tags: ['admin-team'], summary: 'Change what a teammate can do, or switch them on or off', ...secured, params: userIdParams, body: patchMemberBody, response: { 200: teamMemberResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse } },
    handler: async (req) => ({ member: await iamService.update(me(req), req.params.userId, req.body) }),
  });

  r.delete('/admin/team/:userId', {
    preValidation: app.requireRole('admin'),
    config: writeLimit,
    schema: { tags: ['admin-team'], summary: 'Take the admin role away (super admin only)', ...secured, params: userIdParams, response: { 200: teamRemoveResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse } },
    handler: async (req) => iamService.remove(me(req), req.params.userId),
  });
}
