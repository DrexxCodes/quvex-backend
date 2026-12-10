import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { sellerProductsQuery, usernameParams } from './schema.js';
import { sellersService } from './service.js';

type Who = { Params: z.infer<typeof usernameParams> };

const edgeCache = (reply: FastifyReply) => reply.header('cache-control', 'public, max-age=0, s-maxage=10, stale-while-revalidate=30');

export const sellersController = {
  profile: async (req: FastifyRequest<Who>, reply: FastifyReply) => {
    edgeCache(reply);
    return { seller: await sellersService.profile(req.params.username) };
  },
  products: async (req: FastifyRequest<Who & { Querystring: z.infer<typeof sellerProductsQuery> }>, reply: FastifyReply) => {
    edgeCache(reply);
    return sellersService.products(req.params.username, req.query);
  },
};
