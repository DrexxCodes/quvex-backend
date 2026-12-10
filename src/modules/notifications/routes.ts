import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { deviceBody, errorResponse, listQuery, listResponse, okResponse, readBody, unreadResponse, unregisterBody } from './schema.js';
import { notificationsService } from './service.js';

/** My inbox (the notification centre) and my devices for push. The inbox is the same table the email and push jobs work from. */
export default async function notificationsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const opts = { preValidation: app.requireAuth, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };

  r.get('/notifications', { ...opts, schema: { tags: ['notifications'], summary: 'My notifications, newest first', ...secured, querystring: listQuery, response: { 200: listResponse, 400: errorResponse, 401: errorResponse } }, handler: async (req) => notificationsService.list(me(req).userId, req.query) });
  r.get('/notifications/unread-count', { ...opts, schema: { tags: ['notifications'], summary: 'How many I have not read', ...secured, response: { 200: unreadResponse, 401: errorResponse } }, handler: async (req) => notificationsService.unread(me(req).userId) });
  r.post('/notifications/read', { ...opts, schema: { tags: ['notifications'], summary: 'Mark some, or all, as read', ...secured, body: readBody, response: { 200: okResponse, 400: errorResponse, 401: errorResponse } }, handler: async (req) => notificationsService.markRead(me(req).userId, req.body) });
  r.post('/notifications/devices', { ...opts, schema: { tags: ['notifications'], summary: 'Register this device for push', ...secured, body: deviceBody, response: { 200: okResponse, 400: errorResponse, 401: errorResponse } }, handler: async (req) => notificationsService.registerDevice(me(req).userId, req.body.token, req.body.platform, req.headers['user-agent'] ?? null) });
  r.delete('/notifications/devices', { ...opts, schema: { tags: ['notifications'], summary: 'Stop push on this device (sign-out)', ...secured, body: unregisterBody, response: { 200: okResponse, 400: errorResponse, 401: errorResponse } }, handler: async (req) => notificationsService.removeDevice(me(req).userId, req.body.token) });
}
