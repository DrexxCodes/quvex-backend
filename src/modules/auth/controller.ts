import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { unauthorized } from '../../lib/errors.js';
import type { onboardBody, updateMeBody, updateStoreBody, usernameQuery } from './schema.js';
import { authService } from './service.js';

const userId = (req: FastifyRequest) => {
  if (!req.auth) throw unauthorized();
  return req.auth.userId;
};

export const authController = {
  me: async (req: FastifyRequest) => authService.me(userId(req)),

  updateMe: async (req: FastifyRequest<{ Body: z.infer<typeof updateMeBody> }>) => {
    const user = await authService.updateMe(userId(req), req.body);
    const { business } = await authService.me(user.id);
    return { user, business };
  },

  usernameAvailable: async (req: FastifyRequest<{ Querystring: z.infer<typeof usernameQuery> }>) =>
    authService.checkUsername(req.query.username),

  onboardSeller: async (req: FastifyRequest<{ Body: z.infer<typeof onboardBody> }>, reply: FastifyReply) => {
    const business = await authService.onboardSeller(userId(req), req.body);
    return reply.code(201).send({ business });
  },

  updateStore: async (req: FastifyRequest<{ Body: z.infer<typeof updateStoreBody> }>) => ({
    business: await authService.updateStore(userId(req), req.body),
  }),
};
