import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { checkoutBody, checkoutStartResponse, errorResponse, verifyBody, verifyResponse } from './schema.js';
import { checkoutService } from './service.js';

/** Checkout is open to guests: `req.auth` is null for them. Admins are refused inside the service. */
export default async function checkoutRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/checkout', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      tags: ['checkout'],
      summary: 'Start the one Paystack payment for a cart. Splits into one order per seller, holds the stock, returns the payment page. Same idempotency key returns the same payment page',
      body: checkoutBody,
      response: { 200: checkoutStartResponse, 400: errorResponse, 403: errorResponse, 409: errorResponse, 422: errorResponse, 502: errorResponse, 503: errorResponse },
    },
    handler: async (req) => checkoutService.start(req.auth, req.body),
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
