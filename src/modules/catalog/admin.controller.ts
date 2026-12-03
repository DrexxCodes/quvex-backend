import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { adminCatalogService as service } from './admin.service.js';
import type { createCategoryBody, createSubCategoryBody, idParams, reorderBody, updateCategoryBody, updateSubCategoryBody } from './admin.schema.js';

type Params = { Params: z.infer<typeof idParams> };

export const adminCatalogController = {
  list: async () => ({ categories: await service.listCategories() }),

  create: async (req: FastifyRequest<{ Body: z.infer<typeof createCategoryBody> }>, reply: FastifyReply) =>
    reply.code(201).send({ category: await service.createCategory(req.body) }),

  update: async (req: FastifyRequest<Params & { Body: z.infer<typeof updateCategoryBody> }>) => ({
    category: await service.updateCategory(req.params.id, req.body),
  }),

  remove: async (req: FastifyRequest<Params>) => (await service.deleteCategory(req.params.id), { ok: true as const }),

  reorder: async (req: FastifyRequest<{ Body: z.infer<typeof reorderBody> }>) => ({ categories: await service.reorderCategories(req.body.ids) }),

  createSub: async (req: FastifyRequest<Params & { Body: z.infer<typeof createSubCategoryBody> }>, reply: FastifyReply) =>
    reply.code(201).send({ subCategory: await service.createSubCategory(req.params.id, req.body) }),

  updateSub: async (req: FastifyRequest<Params & { Body: z.infer<typeof updateSubCategoryBody> }>) => ({
    subCategory: await service.updateSubCategory(req.params.id, req.body),
  }),

  removeSub: async (req: FastifyRequest<Params>) => (await service.deleteSubCategory(req.params.id), { ok: true as const }),

  reorderSubs: async (req: FastifyRequest<Params & { Body: z.infer<typeof reorderBody> }>) => ({
    category: await service.reorderSubCategories(req.params.id, req.body.ids),
  }),

  recount: async () => service.recount(),
};
