import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { auditQuery, auditResponse, banBody, businessDetailResponse, businessesQuery, businessesResponse, businessResponse, errorResponse, handleReportBody, handleReportResponse, idParams, reportsQuery, reportsResponse, suspendBody } from './schema.js';
import { evidenceResponse } from '../chat/schema.js';
import { chatService } from '../chat/service.js';
import { moderationService as svc } from './service.js';

/** Admin: stores (suspend / ban / restore / approve), the reports queue, and the audit log viewer. Every change is audited in the same transaction. */
export default async function moderationRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const admin = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return { id: req.auth.userId, email: req.auth.email ?? null };
  };
  const adm = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse };

  r.get('/admin/businesses', { ...adm, schema: { tags: ['admin-moderation'], summary: 'Stores, newest first. Search by name, username or owner email', ...secured, querystring: businessesQuery, response: { 200: businessesResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => svc.businesses(req.query) });
  r.get('/admin/businesses/:id', { ...adm, schema: { tags: ['admin-moderation'], summary: 'One store with its moderation history', ...secured, params: idParams, response: { 200: businessDetailResponse, ...fail } }, handler: async (req) => svc.business(req.params.id) });
  r.post('/admin/businesses/:id/approve', { ...adm, schema: { tags: ['admin-moderation'], summary: 'Approve a store that is waiting', ...secured, params: idParams, response: { 200: businessResponse, ...fail } }, handler: async (req) => svc.move(req.params.id, { to: 'active' }, admin(req)) });
  r.post('/admin/businesses/:id/suspend', {
    ...adm,
    schema: { tags: ['admin-moderation'], summary: 'Suspend: banner for the owner, no withdrawals (and no publishing if asked). Orders still arrive. An end date lifts it by itself', ...secured, params: idParams, body: suspendBody, response: { 200: businessResponse, ...fail } },
    handler: async (req) => svc.move(req.params.id, { to: 'suspended', reason: req.body.reason, durationDays: req.body.durationDays ?? null, blockPublishing: req.body.blockPublishing }, admin(req)),
  });
  r.post('/admin/businesses/:id/ban', { ...adm, schema: { tags: ['admin-moderation'], summary: 'Ban: storefront hidden, seller area closed. Only an admin restores it', ...secured, params: idParams, body: banBody, response: { 200: businessResponse, ...fail } }, handler: async (req) => svc.move(req.params.id, { to: 'banned', reason: req.body.reason }, admin(req)) });
  r.post('/admin/businesses/:id/restore', { ...adm, schema: { tags: ['admin-moderation'], summary: 'Lift a suspension or ban', ...secured, params: idParams, response: { 200: businessResponse, ...fail } }, handler: async (req) => svc.move(req.params.id, { to: 'restore' }, admin(req)) });

  r.get('/admin/reports', { ...adm, schema: { tags: ['admin-moderation'], summary: 'Reports on products, lodges, roommate posts and stores', ...secured, querystring: reportsQuery, response: { 200: reportsResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => svc.reports(req.query) });
  r.post('/admin/reports/:id', { ...adm, schema: { tags: ['admin-moderation'], summary: 'Dismiss, or take the thing down (the note is what its owner reads). Closes every open report on the same target', ...secured, params: idParams, body: handleReportBody, response: { 200: handleReportResponse, ...fail } }, handler: async (req) => svc.handleReport(req.params.id, req.body, admin(req)) });

  r.get('/admin/reports/:id/chat', { ...adm, schema: { tags: ['admin-moderation'], summary: 'For a report on a chat person or room: the last messages saved when it was filed', ...secured, params: idParams, response: { 200: evidenceResponse, ...fail } }, handler: async (req) => chatService.evidence(req.params.id) });

  r.get('/admin/audit', { ...adm, schema: { tags: ['admin-moderation'], summary: 'The audit log, newest first. Filter by area, entity, actor, dates or text', ...secured, querystring: auditQuery, response: { 200: auditResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => svc.audit(req.query) });
}
