import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { paymentsController as c } from './controller.js';
import { errorResponse, paystackStatusResponse, saveKeysBody, startResponse, testKeysBody, testReportResponse, verifyBody, verifyResponse } from './schema.js';

export default async function paymentsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const secured = { security: [{ bearerAuth: [] }] };
  const admin = { preValidation: app.requireRole('admin') };
  const seller = { preValidation: app.requireSeller() };
  const idParams = z.object({ id: z.uuid() });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse };

  r.get('/admin/paystack', {
    ...admin,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { tags: ['admin-paystack'], summary: 'Which Paystack keys are saved (masked), and whether the account is in test or live mode', ...secured, response: { 200: paystackStatusResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.status,
  });

  r.post('/admin/paystack/test', {
    ...admin,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      tags: ['admin-paystack'],
      summary: 'Test Connection: calls Paystack with the key in the body (or the saved key) and reports valid, invalid or unreachable, and test or live mode',
      ...secured,
      body: testKeysBody,
      response: { 200: testReportResponse, ...fail },
    },
    handler: c.test,
  });

  r.put('/admin/paystack/keys', {
    ...admin,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      tags: ['admin-paystack'],
      summary: 'Save Paystack keys, encrypted. A secret key Paystack rejects is never stored (422). Keys are never returned, only masked',
      ...secured,
      body: saveKeysBody,
      response: { 200: paystackStatusResponse, ...fail, 422: errorResponse, 502: errorResponse, 503: errorResponse },
    },
    handler: c.saveKeys,
  });

  r.post('/seller/products/:id/upload-payment', {
    ...seller,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      tags: ['seller-products'],
      summary: 'Start the publishing fee checkout. Returns the Paystack page to send the seller to (an open checkout is reused)',
      ...secured,
      params: idParams,
      response: { 200: startResponse, ...fail, 404: errorResponse, 409: errorResponse, 422: errorResponse, 502: errorResponse, 503: errorResponse },
    },
    handler: c.startUpload,
  });

  r.post('/seller/products/:id/upload-payment/verify', {
    ...seller,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      tags: ['seller-products'],
      summary: 'Settle a publishing fee after the seller returns from Paystack. paid, pending (try again) or failed. Idempotent',
      ...secured,
      params: idParams,
      body: verifyBody,
      response: { 200: verifyResponse, ...fail, 404: errorResponse, 502: errorResponse, 503: errorResponse },
    },
    handler: c.verifyUpload,
  });
}
