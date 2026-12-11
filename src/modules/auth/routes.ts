import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authController } from './controller.js';
import { businessSchema, errorResponse, meResponse, onboardBody, updateMeBody, updateStoreBody, usernameQuery, usernameResponse } from './schema.js';

export default async function authRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };

  r.get('/auth/me', {
    preValidation: app.requireAuth,
    schema: { tags: ['auth'], summary: 'Current user, role and business', ...secured, response: { 200: meResponse, 401: errorResponse } },
    handler: authController.me,
  });

  r.patch('/auth/me', {
    preValidation: app.requireAuth,
    schema: { tags: ['auth'], summary: 'Update name or phone', ...secured, body: updateMeBody, response: { 200: meResponse, 401: errorResponse } },
    handler: authController.updateMe,
  });

  r.get('/auth/username-available', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      tags: ['auth'],
      summary: 'Is this store username free? Public, rate limited.',
      querystring: usernameQuery,
      response: { 200: usernameResponse },
    },
    handler: authController.usernameAvailable,
  });

  r.post('/auth/seller/onboard', {
    preValidation: app.requireAuth,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      tags: ['auth'],
      summary: 'Create the business profile and become a seller (status starts as pending)',
      ...secured,
      body: onboardBody,
      response: { 201: z.object({ business: businessSchema }), 400: errorResponse, 401: errorResponse, 403: errorResponse, 409: errorResponse },
    },
    handler: authController.onboardSeller,
  });

  r.patch('/auth/seller/store', {
    preValidation: app.requireAuth,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      tags: ['auth'],
      summary: 'Change the store logo or cover (files must be in your own folder of business-media)',
      ...secured,
      body: updateStoreBody,
      response: { 200: z.object({ business: businessSchema }), 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse },
    },
    handler: authController.updateStore,
  });
}
