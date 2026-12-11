import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { unauthorized } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { checkQuery, checkResponse, claimBody, claimResponse, codeDetailResponse, codeListResponse, errorResponse, generateResponse, idParams, listQuery, myReferralsResponse, signupListResponse } from './schema.js';
import { referralsService as s } from './service.js';

/** My referral code and numbers, the public code check, and the admin views (guarded by scope `referrals.view`, see iam/route-scopes.ts). */
export default async function referralsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const me = (req: { auth: AuthContext | null }) => {
    if (!req.auth) throw unauthorized();
    return req.auth;
  };
  const user = { preValidation: app.requireAuth, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const adm = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };

  r.get('/referrals/me', { ...user, schema: { tags: ['referrals'], summary: 'My code, my all-time total and my last 7 days', ...secured, response: { 200: myReferralsResponse, 401: errorResponse } }, handler: async (req) => s.mine(me(req).userId) });

  r.post('/referrals/me/code', {
    preValidation: app.requireAuth,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['referrals'], summary: 'Generate my referral code (qvx-xxxxxx). Safe to repeat: you keep the one you have', ...secured, response: { 200: generateResponse, 401: errorResponse, 503: errorResponse } },
    handler: async (req) => s.generate(me(req).userId),
  });

  r.get('/referrals/check', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { tags: ['referrals'], summary: 'Is this a real referral code? Public, rate limited', querystring: checkQuery, response: { 200: checkResponse } },
    handler: async (req) => s.check(req.query.code),
  });

  r.post('/referrals/claim', {
    preValidation: app.requireAuth,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['referrals'], summary: 'Attach a code to my brand-new account (Google sign-in). Only works in the first day and only once', ...secured, body: claimBody, response: { 200: claimResponse, 400: errorResponse, 401: errorResponse } },
    handler: async (req) => s.claim(me(req).userId, req.body.code),
  });

  r.get('/admin/referrals', { ...adm, schema: { tags: ['admin-referrals'], summary: 'Referral codes, newest first (20 at a time)', ...secured, querystring: listQuery, response: { 200: codeListResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } }, handler: async (req) => s.adminList(req.query) });
  r.get('/admin/referrals/:id', { ...adm, schema: { tags: ['admin-referrals'], summary: 'One code with its owner, all-time total and last 7 days', ...secured, params: idParams, response: { 200: codeDetailResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse } }, handler: async (req) => s.adminDetail(req.params.id) });
  r.get('/admin/referrals/:id/signups', { ...adm, schema: { tags: ['admin-referrals'], summary: 'People who signed up with this code, newest first (20 at a time)', ...secured, params: idParams, querystring: listQuery, response: { 200: signupListResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse } }, handler: async (req) => s.adminSignups(req.params.id, req.query) });
}
