import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';
import { config } from '../config/index.js';
import { redisEnabled } from '../providers/redis/index.js';

/** Per IP, per minute, across the whole app. */
export const NORMAL_LIMIT = 300;

/** With Redis the catalogue is served from cache, so the normal limit is fine. Without it every request reaches the database: the limit drops. */
export const globalLimit = (hasRedis: boolean = redisEnabled(), fallback: number = config.FALLBACK_RATE_LIMIT_MAX): number =>
  hasRedis ? NORMAL_LIMIT : Math.min(NORMAL_LIMIT, fallback);

/**
 * Global soft limit. Auth and payment routes set stricter per-route limits
 * with `config: { rateLimit: { max, timeWindow } }`. Redis not configured = a tighter limit on every route that has none of its own.
 */
export default fp(async (app) => {
  const max = globalLimit();
  if (max < NORMAL_LIMIT) app.log.warn({ max }, 'Upstash Redis is not configured: nothing is cached and the app-wide rate limit is tightened');
  if (max < NORMAL_LIMIT) {
    // "Across the app" means routes with their own, looser limit too (for example the catalogue at 120/min): none may exceed the tightened cap.
    app.addHook('onRoute', (route) => {
      const rl = (route.config as { rateLimit?: { max?: unknown } } | undefined)?.rateLimit;
      if (rl && typeof rl.max === 'number' && rl.max > max) rl.max = max;
    });
  }
  await app.register(rateLimit, {
    global: true,
    max,
    timeWindow: '1 minute',
    allowList: (req) => req.url.startsWith('/health'),
  });
}, { name: 'rate-limit' });
