import type { FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { forbidden, unauthorized } from '../lib/errors.js';
import type { Role } from '../modules/auth/types.js';

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

declare module 'fastify' {
  interface FastifyInstance {
    /** Any signed-in user. */
    requireAuth: Guard;
    /** Signed in with one of these roles. */
    requireRole: (...roles: Role[]) => Guard;
    /**
     * Seller area: role `seller` plus a business that is not banned.
     * `pending` and `suspended` businesses pass (they can set up, see orders and the dashboard);
     * withdrawals and publishing add their own status checks in later stages.
     */
    requireSeller: () => Guard;
  }
}

/**
 * Use guards as `preValidation` so an anonymous caller gets 401 before the body is validated
 * (otherwise a bad body would answer 400 and leak the schema to guests).
 */
export default fp(
  async (app) => {
    const requireAuth: Guard = async (req) => {
      if (!req.auth) throw unauthorized();
    };

    app.decorate('requireAuth', requireAuth);

    app.decorate('requireRole', (...roles: Role[]): Guard => async (req, reply) => {
      await requireAuth(req, reply);
      if (!roles.includes(req.auth!.role)) throw forbidden();
    });

    app.decorate('requireSeller', (): Guard => async (req, reply) => {
      await requireAuth(req, reply);
      const { role, business } = req.auth!;
      if (role !== 'seller' || !business) throw forbidden('A business profile is required');
      if (business.status === 'banned') throw forbidden('This business has been banned');
    });
  },
  { name: 'rbac', dependencies: ['auth'] },
);
