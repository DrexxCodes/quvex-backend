import { Redis } from '@upstash/redis';
import { config } from '../../config/index.js';

let client: Redis | null | undefined;

/**
 * Upstash Redis over REST (no sockets to keep open, fine for serverless and long-running hosts alike).
 * Returns null when UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set, so callers skip caching and the rate limiter tightens.
 */
export function redis(): Redis | null {
  if (client !== undefined) return client;
  const { UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token } = config;
  client = url && token ? new Redis({ url, token, retry: { retries: 1, backoff: () => 100 } }) : null;
  return client;
}

export const redisEnabled = (): boolean => redis() !== null;
