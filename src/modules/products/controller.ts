import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import type { idParams, listQuery, productBody, statusBody } from './schema.js';
import { productsService } from './service.js';
import type { SellerContext } from './types.js';

/** requireSeller guarantees a business, this only narrows the type. */
function seller(req: FastifyRequest): SellerContext {
  if (!req.auth) throw unauthorized();
  if (!req.auth.business) throw forbidden('A business profile is required');
  return { userId: req.auth.userId, businessId: req.auth.business.id };
}

type Id = { Params: z.infer<typeof idParams> };

export const productsController = {
  list: async (req: FastifyRequest<{ Querystring: z.infer<typeof listQuery> }>) => productsService.list(seller(req), req.query),

  get: async (req: FastifyRequest<Id>) => ({ product: await productsService.get(seller(req), req.params.id) }),

  create: async (req: FastifyRequest<{ Body: z.infer<typeof productBody> }>, reply: FastifyReply) =>
    reply.code(201).send({ product: await productsService.create(seller(req), req.body, req.log) }),

  update: async (req: FastifyRequest<Id & { Body: z.infer<typeof productBody> }>) => ({
    product: await productsService.update(seller(req), req.params.id, req.body, req.log),
  }),

  remove: async (req: FastifyRequest<Id>) => {
    await productsService.remove(seller(req), req.params.id, req.log);
    return { ok: true as const };
  },

  status: async (req: FastifyRequest<Id & { Body: z.infer<typeof statusBody> }>) => ({
    product: await productsService.changeStatus(seller(req), req.params.id, req.body.action),
  }),

  duplicate: async (req: FastifyRequest<Id>, reply: FastifyReply) => reply.code(201).send({ product: await productsService.duplicate(seller(req), req.params.id, req.log) }),
};
