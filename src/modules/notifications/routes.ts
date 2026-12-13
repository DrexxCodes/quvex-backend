import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { deletedResponse, deviceBody, errorResponse, idParams, listQuery, listResponse, okResponse, readBody, unreadResponse, unregisterBody } from './schema.js';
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
  r.post('/notifications/devices', { ...opts, schema: { tags: ['notifications'], summary: 'Notifications on for this device: stores its token, my email and role in Firestore', ...secured, body: deviceBody, response: { 200: okResponse, 400: errorResponse, 401: errorResponse } }, handler: async (req) => notificationsService.registerDevice(me(req), req.body.token, req.body.platform, req.headers['user-agent'] ?? null, req.log) });
  r.delete('/notifications/devices', { ...opts, schema: { tags: ['notifications'], summary: 'Notifications off (or sign-out): deletes this device from Firestore', ...secured, body: unregisterBody, response: { 200: okResponse, 400: errorResponse, 401: errorResponse } }, handler: async (req) => notificationsService.removeDevice(me(req).userId, req.body.token) });

  // Delete from my list. "read" is declared before ":id" only for readability; the id must be a uuid, so the two never clash.
  r.delete('/notifications/read', { ...opts, schema: { tags: ['notifications'], summary: 'Delete every notification I have read', ...secured, response: { 200: deletedResponse, 401: errorResponse } }, handler: async (req) => notificationsService.removeRead(me(req).userId) });
  r.delete('/notifications/:id', { ...opts, schema: { tags: ['notifications'], summary: 'Delete one of my notifications', ...secured, params: idParams, response: { 200: deletedResponse, 400: errorResponse, 401: errorResponse, 404: errorResponse } }, handler: async (req) => notificationsService.remove(me(req).userId, req.params.id) });
}
