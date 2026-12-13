import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { detailResponse, disableBody, disableResponse, errorResponse, idParams, lookupQuery, resetResponse, withdrawalPage, withdrawalsQuery } from './schema.js';
import { usersService as svc } from './service.js';

/** Admin: look a person up by email (profile, referrals, store, withdrawals, push devices) and switch them off or on or send a password reset. Scopes are in iam/route-scopes.ts. */
export default async function usersRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const adm = { preValidation: app.requireRole('admin') };
  const read = { ...adm, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const write = { ...adm, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };

  r.get('/admin/users', { ...read, schema: { tags: ['admin-users'], summary: 'Find a person by email: profile, referrals, store, withdrawals and push devices', ...secured, querystring: lookupQuery, response: { 200: detailResponse, ...fail } }, handler: async (req) => svc.lookup(req.query.email) });
  r.get('/admin/users/:id/withdrawals', { ...read, schema: { tags: ['admin-users'], summary: "A store owner's withdrawals, newest first (account numbers cut to the last four digits)", ...secured, params: idParams, querystring: withdrawalsQuery, response: { 200: withdrawalPage, ...fail } }, handler: async (req) => svc.withdrawals(req.params.id, req.query) });
  r.post('/admin/users/:id/disable', { ...write, schema: { tags: ['admin-users'], summary: 'Switch an account off: signed out at once, sign-in blocked, push devices removed', ...secured, params: idParams, body: disableBody, response: { 200: disableResponse, ...fail } }, handler: async (req) => svc.disable(me(req), req.params.id, req.body.reason, req.log) });
  r.post('/admin/users/:id/enable', { ...write, schema: { tags: ['admin-users'], summary: 'Switch an account back on', ...secured, params: idParams, response: { 200: disableResponse, ...fail } }, handler: async (req) => svc.enable(me(req), req.params.id, req.log) });
  r.post('/admin/users/:id/password-reset', { ...write, schema: { tags: ['admin-users'], summary: 'Email the person a password reset link', ...secured, params: idParams, response: { 200: resetResponse, ...fail } }, handler: async (req) => svc.passwordReset(me(req), req.params.id, req.log) });
}
