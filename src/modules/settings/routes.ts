import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { settingsController as c } from './controller.js';
import { errorResponse, publicSettingsResponse, settingsResponse, updateSettingsBody } from './schema.js';

export default async function settingsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const admin = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const secured = { security: [{ bearerAuth: [] }] };

  r.get('/settings/public', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['settings'], summary: 'The settings the publish flow needs (approval toggles, upload fee). Public, never cached', response: { 200: publicSettingsResponse } },
    handler: c.public,
  });

  r.get('/admin/settings', {
    ...admin,
    schema: { tags: ['admin-settings'], summary: 'Every platform setting', ...secured, response: { 200: settingsResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.all,
  });

  r.patch('/admin/settings', {
    ...admin,
    schema: {
      tags: ['admin-settings'],
      summary: 'Change one or more platform settings. Takes effect on the very next request. Audited',
      ...secured,
      body: updateSettingsBody,
      response: { 200: settingsResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse, 422: errorResponse },
    },
    handler: c.update,
  });
}
