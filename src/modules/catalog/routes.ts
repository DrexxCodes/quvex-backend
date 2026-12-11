import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import adminCatalogRoutes from './admin.routes.js';
import { catalogController } from './controller.js';
import { z } from 'zod';
import { getProductDetail } from './detail.js';
import { categoriesResponse, categoryResponse, categorySlugParams, errorResponse, productDetailResponse, productListQuery, productListResponse, recentProductsResponse } from './schema.js';

export default async function catalogRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/catalog/categories', {
    schema: {
      tags: ['catalog'],
      summary: 'Every active category with its sub categories and product_count (one query, edge cacheable)',
      response: { 200: categoriesResponse },
    },
    handler: catalogController.categories,
  });

  r.get('/catalog/categories/:slug', {
    schema: {
      tags: ['catalog'],
      summary: 'One active category by slug',
      params: categorySlugParams,
      response: { 200: categoryResponse, 404: errorResponse },
    },
    handler: catalogController.category,
  });

  r.get('/catalog/products', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: {
      tags: ['catalog'],
      summary: 'Browse and search products. Filters work inside a category (or site wide). Cursor pagination.',
      querystring: productListQuery,
      response: { 200: productListResponse, 400: errorResponse },
    },
    handler: catalogController.products,
  });

  r.get('/catalog/recent', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: {
      tags: ['catalog'],
      summary: 'The 20 newest listed products (home page). Cached in Redis for 5 minutes when Upstash is configured',
      response: { 200: recentProductsResponse },
    },
    handler: catalogController.recent,
  });

  r.get('/catalog/products/:id', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: {
      tags: ['catalog'],
      summary: 'One live product for its page: gallery, option groups with stock flags, low stock, seller. Hidden or draft products are 404',
      params: z.object({ id: z.uuid() }),
      response: { 200: productDetailResponse, 404: errorResponse },
    },
    handler: async (req, reply) => {
      reply.header('cache-control', 'public, max-age=0, s-maxage=10, stale-while-revalidate=30');
      return { product: await getProductDetail(req.params.id) };
    },
  });

  await app.register(adminCatalogRoutes);
}
