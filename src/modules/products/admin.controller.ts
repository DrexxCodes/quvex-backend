import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { unauthorized } from '../../lib/errors.js';
import { adminProductsService as service } from './admin.service.js';
import type { rejectBody, queueQuery } from './admin.schema.js';
import type { idParams } from './schema.js';

type Params = { Params: z.infer<typeof idParams> };
const actor = (req: FastifyRequest) => {
  if (!req.auth) throw unauthorized();
  return { id: req.auth.userId, email: req.auth.email };
};

export const adminProductsController = {
  queue: async (req: FastifyRequest<{ Querystring: z.infer<typeof queueQuery> }>) => service.queue(req.query),
  detail: async (req: FastifyRequest<Params>) => service.detail(req.params.id),
  approve: async (req: FastifyRequest<Params>) => {
    const r = await service.approve(req.params.id, actor(req));
    return { id: req.params.id, status: r.status };
  },
  reject: async (req: FastifyRequest<Params & { Body: z.infer<typeof rejectBody> }>) => {
    const r = await service.reject(req.params.id, req.body.reason, actor(req));
    return { id: req.params.id, status: r.status };
  },
};
