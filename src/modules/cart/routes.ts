import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import { cartBody, cartResponse, errorResponse, quoteResponse } from './schema.js';
import { cartService } from './service.js';

/**
 * Cart. Guests keep their cart in the browser and only call /cart/quote (open to everyone, rate limited).
 * Signed-in buyers also save it: GET, PUT (replace) and POST merge (guest cart joins the saved one on login).
 */
export default async function cartRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const authed = { preValidation: app.requireAuth, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: { userId: string } | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth.userId;
  };

  r.post('/cart/quote', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: {
      tags: ['cart'],
      summary: 'Price a cart (guest or signed in): current prices, stock check, what blocks each line, grouped per seller with fees. Prices are never taken from the client',
      body: cartBody,
      response: { 200: quoteResponse, 400: errorResponse },
    },
    // A seller cannot buy their own product, so the quote tells them early.
    handler: async (req) => ({ quote: await cartService.quote(req.body.items, req.auth?.business?.id ?? null) }),
  });

  r.get('/cart', {
    ...authed,
    schema: { tags: ['cart'], summary: 'My saved cart (lines only)', ...secured, response: { 200: cartResponse, 401: errorResponse } },
    handler: async (req) => ({ items: await cartService.get(me(req)) }),
  });

  r.put('/cart', {
    ...authed,
    schema: { tags: ['cart'], summary: 'Replace my saved cart', ...secured, body: cartBody, response: { 200: cartResponse, 400: errorResponse, 401: errorResponse } },
    handler: async (req) => ({ items: await cartService.replace(me(req), req.body.items) }),
  });

  r.post('/cart/merge', {
    ...authed,
    schema: { tags: ['cart'], summary: 'Merge a guest cart into my saved cart on login. The same line adds up (capped at 99)', ...secured, body: cartBody, response: { 200: cartResponse, 400: errorResponse, 401: errorResponse } },
    handler: async (req) => ({ items: await cartService.merge(me(req), req.body.items) }),
  });
}
