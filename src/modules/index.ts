import type { FastifyInstance } from 'fastify';
import adminRoutes from './admin/routes.js';
import analyticsRoutes from './analytics/routes.js';
import authRoutes from './auth/routes.js';
import catalogRoutes from './catalog/routes.js';
import cartRoutes from './cart/routes.js';
import checkoutRoutes from './checkout/routes.js';
import devicesRoutes from './devices/routes.js';
import healthRoutes from './health/routes.js';
import iamRoutes from './iam/routes.js';
import escrowRoutes from './escrow/routes.js';
import inventoryRoutes from './inventory/routes.js';
import adminLodgesRoutes from './lodges/admin.routes.js';
import locationsRoutes from './locations/routes.js';
import lodgesRoutes from './lodges/routes.js';
import roommatesRoutes from './roommates/routes.js';
import verificationRoutes from './verification/routes.js';
import chatRoutes from './chat/routes.js';
import moderationRoutes from './moderation/routes.js';
import adminNotificationsRoutes from './notifications/admin.routes.js';
import notificationsRoutes from './notifications/routes.js';
import ordersRoutes from './orders/routes.js';
import paymentsRoutes from './payments/routes.js';
import adminProductsRoutes from './products/admin.routes.js';
import productsRoutes from './products/routes.js';
import refundsRoutes from './refunds/routes.js';
import referralsRoutes from './referrals/routes.js';
import reviewsRoutes from './reviews/routes.js';
import sellersRoutes from './sellers/routes.js';
import settingsRoutes from './settings/routes.js';
import usersRoutes from './users/routes.js';
import walletRoutes from './wallet/routes.js';
import walletAdminRoutes from './wallet/admin.routes.js';
import webhooksRoutes from './webhooks/routes.js';

/**
 * Every module exposes a default Fastify plugin from its `routes.ts`.
 * Register new modules here. Each module = routes, controller, service, repository, schema, types.
 */
export async function registerModules(app: FastifyInstance) {
  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(catalogRoutes);
  await app.register(sellersRoutes);
  await app.register(productsRoutes);
  await app.register(adminProductsRoutes);
  await app.register(settingsRoutes);
  await app.register(paymentsRoutes);
  await app.register(adminRoutes);
  await app.register(cartRoutes);
  await app.register(checkoutRoutes);
  await app.register(ordersRoutes);
  await app.register(refundsRoutes);
  await app.register(inventoryRoutes);
  await app.register(analyticsRoutes);
  await app.register(devicesRoutes);
  await app.register(walletRoutes);
  await app.register(walletAdminRoutes);
  await app.register(locationsRoutes);
  await app.register(verificationRoutes);
  await app.register(roommatesRoutes);
  await app.register(lodgesRoutes);
  await app.register(adminLodgesRoutes);
  await app.register(escrowRoutes);
  await app.register(reviewsRoutes);
  await app.register(moderationRoutes);
  await app.register(chatRoutes);
  await app.register(notificationsRoutes);
  await app.register(adminNotificationsRoutes);
  await app.register(usersRoutes);
  await app.register(iamRoutes);
  await app.register(referralsRoutes);
  await app.register(webhooksRoutes);
}
