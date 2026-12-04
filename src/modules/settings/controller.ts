import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { unauthorized } from '../../lib/errors.js';
import type { updateSettingsBody } from './schema.js';
import { settingsService } from './service.js';

export const settingsController = {
  public: async (_req: FastifyRequest, reply: FastifyReply) => {
    // Never cached: a toggle must reach sellers on their next page load.
    reply.header('cache-control', 'no-store');
    return { settings: await settingsService.getPublic() };
  },

  all: async () => ({ settings: await settingsService.getAll() }),

  update: async (req: FastifyRequest<{ Body: z.infer<typeof updateSettingsBody> }>) => {
    if (!req.auth) throw unauthorized();
    return { settings: await settingsService.update(req.body, { id: req.auth.userId, email: req.auth.email }) };
  },
};
