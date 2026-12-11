import { config } from '../config/index.js';
import { redis } from '../providers/redis/index.js';

/** The two calls the cache needs, so tests can pass a fake instead of Upstash. */
export interface CacheStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, opts: { ex: number }): Promise<unknown>;
}

const inflight = new Map<string, Promise<unknown>>();

/** `quvex:local:catalog:recent` style keys: local and prod can share one Redis database. */
export const cacheKey = (...parts: string[]): string => ['quvex', config.APP_ENV, ...parts].join(':');

/**
 * Read-through cache. A hit returns the stored value; a miss runs `loader`, stores the result for `ttlSeconds` (the entry then expires by itself,
 * which is the whole invalidation) and returns it. Concurrent misses in one process share one loader run.
 * Redis being down, slow or unconfigured never fails the request: the loader just runs. Loader errors are not cached.
 */
export async function cached<T>(key: string, ttlSeconds: number, loader: () => Promise<T>, store: CacheStore | null = redis()): Promise<T> {
  if (!store) return loader();
  try {
    const hit = await store.get(key);
    if (hit !== null && hit !== undefined) return hit as T;
  } catch {
    return loader();
  }
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const run = (async () => {
    const value = await loader();
    try {
      await store.set(key, value, { ex: ttlSeconds });
    } catch {
      // a failed write only means the next request loads again
    }
    return value;
  })().finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}
