import type { FastifyInstance } from 'fastify';
import adminRoutes from './admin/routes.js';
import authRoutes from './auth/routes.js';
import catalogRoutes from './catalog/routes.js';
import healthRoutes from './health/routes.js';
import paymentsRoutes from './payments/routes.js';
import adminProductsRoutes from './products/admin.routes.js';
import productsRoutes from './products/routes.js';
import settingsRoutes from './settings/routes.js';

/**
 * Every module exposes a default Fastify plugin from its `routes.ts`.
 * Register new modules here. Each module = routes, controller, service, repository, schema, types.
 */
export async function registerModules(app: FastifyInstance) {
  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(catalogRoutes);
  await app.register(productsRoutes);
  await app.register(adminProductsRoutes);
  await app.register(settingsRoutes);
  await app.register(paymentsRoutes);
  await app.register(adminRoutes);
}
