import type { FastifyInstance } from 'fastify';
import authRoutes from './auth/routes.js';
import catalogRoutes from './catalog/routes.js';
import healthRoutes from './health/routes.js';
import productsRoutes from './products/routes.js';

/**
 * Every module exposes a default Fastify plugin from its `routes.ts`.
 * Register new modules here. Each module = routes, controller, service, repository, schema, types.
 */
export async function registerModules(app: FastifyInstance) {
  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(catalogRoutes);
  await app.register(productsRoutes);
}
