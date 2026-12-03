import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { adminCatalogController as c } from './admin.controller.js';
import {
  adminCategoriesResponse,
  adminCategoryResponse,
  adminSubCategoryResponse,
  createCategoryBody,
  createSubCategoryBody,
  idParams,
  okResponse,
  recountResponse,
  reorderBody,
  updateCategoryBody,
  updateSubCategoryBody,
} from './admin.schema.js';
import { errorResponse } from './schema.js';

/** Admin catalogue management. Everything here needs the admin role (guest 401, other roles 403). */
export default async function adminCatalogRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const base = { preValidation: app.requireRole('admin'), config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const doc = (summary: string) => ({ tags: ['admin-catalogue'], summary, security: [{ bearerAuth: [] }] });
  const fail = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse };

  r.get('/admin/catalogue/categories', {
    ...base,
    schema: { ...doc('All categories including inactive ones, with sub categories'), response: { 200: adminCategoriesResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.list,
  });

  r.post('/admin/catalogue/categories', {
    ...base,
    schema: { ...doc('Create a category (slug is made from the name when omitted)'), body: createCategoryBody, response: { 201: adminCategoryResponse, ...fail, 409: errorResponse } },
    handler: c.create,
  });

  r.put('/admin/catalogue/categories/order', {
    ...base,
    schema: { ...doc('Save the drag order of categories'), body: reorderBody, response: { 200: adminCategoriesResponse, ...fail } },
    handler: c.reorder,
  });

  r.post('/admin/catalogue/recount', {
    ...base,
    schema: { ...doc('Rebuild every product_count from the products table (repair tool)'), response: { 200: recountResponse, 401: errorResponse, 403: errorResponse } },
    handler: c.recount,
  });

  r.patch('/admin/catalogue/categories/:id', {
    ...base,
    schema: { ...doc('Edit a category'), params: idParams, body: updateCategoryBody, response: { 200: adminCategoryResponse, ...fail, 409: errorResponse } },
    handler: c.update,
  });

  r.delete('/admin/catalogue/categories/:id', {
    ...base,
    schema: { ...doc('Delete a category (refused while it has products)'), params: idParams, response: { 200: okResponse, ...fail, 409: errorResponse } },
    handler: c.remove,
  });

  r.post('/admin/catalogue/categories/:id/sub-categories', {
    ...base,
    schema: { ...doc('Add a sub category'), params: idParams, body: createSubCategoryBody, response: { 201: adminSubCategoryResponse, ...fail, 409: errorResponse } },
    handler: c.createSub,
  });

  r.put('/admin/catalogue/categories/:id/sub-categories/order', {
    ...base,
    schema: { ...doc('Save the drag order of one category\'s sub categories'), params: idParams, body: reorderBody, response: { 200: adminCategoryResponse, ...fail } },
    handler: c.reorderSubs,
  });

  r.patch('/admin/catalogue/sub-categories/:id', {
    ...base,
    schema: { ...doc('Edit a sub category'), params: idParams, body: updateSubCategoryBody, response: { 200: adminSubCategoryResponse, ...fail, 409: errorResponse } },
    handler: c.updateSub,
  });

  r.delete('/admin/catalogue/sub-categories/:id', {
    ...base,
    schema: { ...doc('Delete a sub category (refused while products use it)'), params: idParams, response: { 200: okResponse, ...fail, 409: errorResponse } },
    handler: c.removeSub,
  });
}
