import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import adminCatalogRoutes from './admin.routes.js';
import { catalogController } from './controller.js';
import { categoriesResponse, categoryResponse, categorySlugParams, errorResponse, productListQuery, productListResponse } from './schema.js';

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

  await app.register(adminCatalogRoutes);
}
