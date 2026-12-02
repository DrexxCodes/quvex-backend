import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';

/**
 * Global soft limit. Auth and payment routes set stricter per-route limits
 * with `config: { rateLimit: { max, timeWindow } }`.
 */
export default fp(async (app) => {
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: '1 minute',
    allowList: (req) => req.url.startsWith('/health'),
  });
}, { name: 'rate-limit' });
