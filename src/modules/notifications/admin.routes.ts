import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { errorResponse, sendBody, sendResponse, sentQuery, sentResponse, statusResponse } from './schema.js';
import { notificationsService } from './service.js';

/** Admin: write to one person or a group (buyers, sellers, staff, everyone), see what was sent, and check that push is wired up. Scopes are in iam/route-scopes.ts. */
export default async function adminNotificationsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const admin = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return { id: req.auth.userId, email: req.auth.email ?? null };
  };
  const adm = { preValidation: app.requireRole('admin') };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse };

  r.get('/admin/notifications/status', { ...adm, config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags: ['admin-notifications'], summary: 'Is push set up? Firebase, Firestore and how many devices each group has', ...secured, response: { 200: statusResponse, 401: errorResponse, 403: errorResponse } }, handler: async () => notificationsService.status() });
  r.get('/admin/notifications/sent', { ...adm, config: { rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { tags: ['admin-notifications'], summary: 'Messages admins sent, newest first', ...secured, querystring: sentQuery, response: { 200: sentResponse, ...fail } }, handler: async (req) => notificationsService.sent(req.query) });
  r.post('/admin/notifications/send', {
    ...adm,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['admin-notifications'], summary: 'Send a notification to one person (by email) or a group: buyers, sellers, staff or everyone. Optional page or https link', ...secured, body: sendBody, response: { 200: sendResponse, 404: errorResponse, ...fail } },
    handler: async (req) => notificationsService.send(admin(req), req.body, req.log),
  });
}
