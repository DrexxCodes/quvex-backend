import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { devicesResponse, errorResponse, pushParams, revokedResponse, revokeOthersBody, sessionParams } from './schema.js';
import { devicesService } from './service.js';

/** "Devices and sessions": what is logged in to my account, what receives my notifications, and a way to cut off anything strange. Any signed-in role. */
export default async function devicesRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const read = { preValidation: app.requireAuth, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const write = { preValidation: app.requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  const fail = { 400: errorResponse, 401: errorResponse, 404: errorResponse, 429: errorResponse };

  r.get('/account/devices', { ...read, schema: { tags: ['account'], summary: 'Logged-in devices and notification devices', ...secured, response: { 200: devicesResponse, ...fail } }, handler: async (req) => devicesService.list(me(req), req.log) });
  r.delete('/account/sessions/:id', { ...write, schema: { tags: ['account'], summary: 'Sign another device out', ...secured, params: sessionParams, response: { 200: revokedResponse, ...fail } }, handler: async (req) => devicesService.revokeSession(me(req), req.params.id, req.log) });
  r.post('/account/sessions/revoke-others', { ...write, schema: { tags: ['account'], summary: 'Sign every other device out', ...secured, body: revokeOthersBody, response: { 200: revokedResponse, ...fail } }, handler: async (req) => devicesService.revokeOthers(me(req), req.body.keepDeviceId, req.log) });
  r.delete('/account/push-devices/:id', { ...write, schema: { tags: ['account'], summary: 'Stop notifications going to one device', ...secured, params: pushParams, response: { 200: revokedResponse, ...fail } }, handler: async (req) => devicesService.revokePushDevice(me(req), req.params.id, req.log) });
}
