import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { productsController as c } from './controller.js';
import { errorResponse, idParams, listQuery, listResponse, okResponse, productBody, productResponse, statusBody } from './schema.js';

/** Seller product management. Everything needs a seller account (guest 401, buyer or admin 403). A seller only ever sees their own rows. */
export default async function productsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = { preValidation: app.requireSeller() };
  const write = { ...base, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['seller-products'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse };

  r.get('/seller/products', {
    ...base,
    schema: { ...doc('My products: status tabs, search, low stock filter, cursor pagination, counts per status'), querystring: listQuery, response: { 200: listResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.list,
  });

  r.post('/seller/products', {
    ...write,
    schema: { ...doc('Create a draft. Every field is optional, so a half filled form can be saved'), body: productBody, response: { 201: productResponse, 400: errorResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.create,
  });

  r.get('/seller/products/:id', {
    ...base,
    schema: { ...doc('One of my products with media, variations and what is still missing to publish'), params: idParams, response: { 200: productResponse, ...fail } },
    handler: c.get,
  });

  r.put('/seller/products/:id', {
    ...write,
    schema: {
      ...doc('Save the whole product (details, photos, variations, stock). Live products must stay complete (422 otherwise)'),
      params: idParams,
      body: productBody,
      response: { 200: productResponse, ...fail, 409: errorResponse, 422: errorResponse },
    },
    handler: c.update,
  });

  r.delete('/seller/products/:id', {
    ...write,
    schema: { ...doc('Delete a draft (published products are archived instead)'), params: idParams, response: { 200: okResponse, ...fail, 409: errorResponse } },
    handler: c.remove,
  });

  r.post('/seller/products/:id/status', {
    ...write,
    schema: {
      ...doc('publish, pause, mark_sold, archive or restore. Publishing needs an approved store and a complete product (403 or 422 otherwise)'),
      params: idParams,
      body: statusBody,
      response: { 200: productResponse, ...fail, 409: errorResponse, 422: errorResponse },
    },
    handler: c.status,
  });

  r.post('/seller/products/:id/duplicate', {
    ...write,
    schema: { ...doc('Copy a product into a new draft'), params: idParams, response: { 201: productResponse, ...fail } },
    handler: c.duplicate,
  });
}
