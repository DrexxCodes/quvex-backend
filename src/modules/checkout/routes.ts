import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import { checkoutBody, checkoutStartResponse, errorResponse, verifyBody, verifyResponse } from './schema.js';
import { checkoutService } from './service.js';

/** Checkout needs an account: guests get 401 before anything else. Admins are refused inside the service. `/checkout/verify` stays open so the Paystack return page works even if the session lapsed. */
export default async function checkoutRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/checkout', {
    preValidation: app.requireAuth,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      tags: ['checkout'],
      summary: 'Start the one Paystack payment for a cart. Signed in only. Splits into one order per seller, holds the stock, returns the payment page. Same idempotency key returns the same payment page',
      security: [{ bearerAuth: [] }],
      body: checkoutBody,
      response: { 200: checkoutStartResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse, 409: errorResponse, 422: errorResponse, 502: errorResponse, 503: errorResponse },
    },
    handler: async (req) => {
      if (!req.auth) throw unauthorized();
      return checkoutService.start(req.auth, req.body);
    },
  });

  r.post('/checkout/verify', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      tags: ['checkout'],
      summary: 'Ask Paystack where a payment stands (the return page calls this; the webhook does the same work). Safe to call repeatedly',
      body: verifyBody,
      response: { 200: verifyResponse, 400: errorResponse, 502: errorResponse, 503: errorResponse },
    },
    handler: async (req) => checkoutService.verify(req.body.reference),
  });
}
