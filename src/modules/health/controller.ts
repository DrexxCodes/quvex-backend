import type { FastifyReply } from 'fastify';
import { getHealth, getReadiness } from './service.js';

export const healthController = {
  live: async () => getHealth(),
  ready: async (_req: unknown, reply: FastifyReply) => {
    const result = await getReadiness();
    return reply.code(result.status === 'ok' ? 200 : 503).send(result);
  },
};
