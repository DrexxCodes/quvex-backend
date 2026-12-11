import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { categorySlugParams, productListQuery } from './schema.js';
import { catalogService } from './service.js';

/** Public reads: safe to cache at the edge for a short time. Counts stay fresh enough for browsing. */
const publicCache = (reply: FastifyReply, sMaxAge: number) =>
  reply.header('cache-control', `public, max-age=0, s-maxage=${sMaxAge}, stale-while-revalidate=${sMaxAge * 4}`);

export const catalogController = {
  categories: async (_req: FastifyRequest, reply: FastifyReply) => {
    publicCache(reply, 30);
    return { categories: await catalogService.listCategories() };
  },

  category: async (req: FastifyRequest<{ Params: z.infer<typeof categorySlugParams> }>, reply: FastifyReply) => {
    publicCache(reply, 30);
    return { category: await catalogService.getCategory(req.params.slug) };
  },

  recent: async (_req: FastifyRequest, reply: FastifyReply) => {
    publicCache(reply, 60);
    return { items: await catalogService.listRecent() };
  },

  products: async (req: FastifyRequest<{ Querystring: z.infer<typeof productListQuery> }>, reply: FastifyReply) => {
    publicCache(reply, 15);
    return catalogService.listProducts(req.query);
  },
};
