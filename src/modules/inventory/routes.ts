import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import { alertsResponse, errorResponse, listQuery, listResponse, movementsQuery, movementsResponse, productParams, stockBody, stockResponse } from './schema.js';
import { inventoryService } from './service.js';
import type { Seller } from './service.js';

/** The seller's inventory screen. Reads are open to suspended sellers; banned ones are turned away by requireSeller. */
export default async function inventoryRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const doc = (summary: string) => ({ tags: ['inventory'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 422: errorResponse };
  const read = { preValidation: app.requireSeller(), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const write = { preValidation: app.requireSeller(), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  const me = (req: { auth: { userId: string; business: { id: string } | null } | null }): Seller => {
    if (!req.auth) throw unauthorized();
    if (!req.auth.business) throw forbidden('A business profile is required');
    return { userId: req.auth.userId, businessId: req.auth.business.id };
  };

  r.get('/seller/inventory', { ...read, schema: { ...doc('Products on the shelf with stock, held units and low flags. Tabs: all, low, out, untracked'), querystring: listQuery, response: { 200: listResponse, ...fail } }, handler: async (req) => inventoryService.list(me(req), req.query) });
  r.get('/seller/inventory/alerts', { ...read, schema: { ...doc('Open low stock alerts (one per crossing; they close themselves when restocked)'), response: { 200: alertsResponse, ...fail } }, handler: async (req) => inventoryService.alerts(me(req)) });
  r.get('/seller/inventory/products/:id/movements', { ...read, schema: { ...doc('Stock history of one product, newest first'), params: productParams, querystring: movementsQuery, response: { 200: movementsResponse, ...fail } }, handler: async (req) => inventoryService.movements(me(req), req.params.id, req.query) });
  r.patch('/seller/inventory/stock', { ...write, schema: { ...doc('Set stock for up to 100 products or options at once. All or nothing'), body: stockBody, response: { 200: stockResponse, ...fail } }, handler: async (req) => inventoryService.setStock(me(req), req.body.updates) });
}
