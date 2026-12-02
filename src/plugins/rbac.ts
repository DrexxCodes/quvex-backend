import type { FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { forbidden, unauthorized } from '../lib/errors.js';

export type Role = 'user' | 'seller' | 'admin';

/** Route guard factory: `preHandler: app.requireRole('admin')`. Real roles arrive in Stage 1. */
export default fp(async (app) => {
  app.decorate('requireRole', (...roles: Role[]) => async (req: FastifyRequest, _reply: FastifyReply) => {
    if (!req.auth) throw unauthorized();
    if (!roles.includes(req.auth.role)) throw forbidden();
  });
}, { name: 'rbac', dependencies: ['auth'] });

declare module 'fastify' {
  interface FastifyInstance {
    requireRole: (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}
