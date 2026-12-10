import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { sellersController } from './controller.js';
import { errorResponse, productListResponse, sellerProductsQuery, sellerProfileResponse, usernameParams } from './schema.js';

/** Public storefront reads. No sign-in needed. */
export default async function sellersRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const limit = { rateLimit: { max: 120, timeWindow: '1 minute' } };

  r.get('/catalog/sellers/:username', {
    config: limit,
    schema: { tags: ['catalog'], summary: 'A seller storefront header: name, logo, banner, bio, stats. Works with or without the leading @. Banned stores are 404', params: usernameParams, response: { 200: sellerProfileResponse, 400: errorResponse, 404: errorResponse } },
    handler: sellersController.profile,
  });

  r.get('/catalog/sellers/:username/products', {
    config: limit,
    schema: { tags: ['catalog'], summary: 'The store\'s listed products, 20 per page by default, keyset cursor (same ordering as site wide browse)', params: usernameParams, querystring: sellerProductsQuery, response: { 200: productListResponse, 400: errorResponse, 404: errorResponse } },
    handler: sellersController.products,
  });
}
