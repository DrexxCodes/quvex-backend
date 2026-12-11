import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { cached } from '../src/lib/cache.js';
import type { CacheStore } from '../src/lib/cache.js';
import { globalLimit, NORMAL_LIMIT } from '../src/plugins/rate-limit.js';

const core = {
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
};

function fakeStore(): CacheStore & { data: Map<string, unknown>; ttl: Map<string, number> } {
  const data = new Map<string, unknown>();
  const ttl = new Map<string, number>();
  return {
    data,
    ttl,
    get: async (k) => data.get(k) ?? null,
    set: async (k, v, o) => {
      data.set(k, v);
      ttl.set(k, o.ex);
    },
  };
}

describe('cached', () => {
  it('loads once, stores with the expiry, then serves from the cache', async () => {
    const store = fakeStore();
    const loader = vi.fn(async () => [{ id: 1 }]);
    expect(await cached('k1', 300, loader, store)).toEqual([{ id: 1 }]);
    expect(await cached('k1', 300, loader, store)).toEqual([{ id: 1 }]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(store.ttl.get('k1')).toBe(300);
  });

  it('shares one loader run between concurrent misses', async () => {
    const store = fakeStore();
    const loader = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return 'v';
    });
    const out = await Promise.all([cached('k2', 60, loader, store), cached('k2', 60, loader, store), cached('k2', 60, loader, store)]);
    expect(out).toEqual(['v', 'v', 'v']);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('just runs the loader when Redis is not configured', async () => {
    const loader = vi.fn(async () => 'fresh');
    expect(await cached('k3', 60, loader, null)).toBe('fresh');
    expect(await cached('k3', 60, loader, null)).toBe('fresh');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('survives Redis failing on read or write', async () => {
    const broken: CacheStore = { get: async () => Promise.reject(new Error('down')), set: async () => Promise.reject(new Error('down')) };
    expect(await cached('k4', 60, async () => 'ok', broken)).toBe('ok');
    const readOnly: CacheStore = { get: async () => null, set: async () => Promise.reject(new Error('down')) };
    expect(await cached('k5', 60, async () => 'ok', readOnly)).toBe('ok');
  });

  it('does not cache a failed load', async () => {
    const store = fakeStore();
    await expect(cached('k6', 60, async () => Promise.reject(new Error('db')), store)).rejects.toThrow('db');
    expect(store.data.has('k6')).toBe(false);
    expect(await cached('k6', 60, async () => 'later', store)).toBe('later');
  });
});

describe('app-wide rate limit', () => {
  it('keeps the normal limit with Redis and tightens it without', () => {
    expect(globalLimit(true, 100)).toBe(NORMAL_LIMIT);
    expect(globalLimit(false, 100)).toBe(100);
    expect(globalLimit(false, 5000)).toBe(NORMAL_LIMIT);
  });
});

describe('upstash env', () => {
  it('is optional, but the two keys come as a pair', () => {
    expect(parseEnv({ APP_ENV: 'local', ...core } as never).FALLBACK_RATE_LIMIT_MAX).toBe(100);
    const url = { UPSTASH_REDIS_REST_URL: 'https://eu1-x.upstash.io' };
    expect(() => parseEnv({ APP_ENV: 'local', ...core, ...url } as never)).toThrow(/UPSTASH_REDIS_REST_TOKEN/);
    expect(() => parseEnv({ APP_ENV: 'local', ...core, UPSTASH_REDIS_REST_TOKEN: 't' } as never)).toThrow(/UPSTASH_REDIS_REST_URL/);
    expect(parseEnv({ APP_ENV: 'local', ...core, ...url, UPSTASH_REDIS_REST_TOKEN: 't' } as never).UPSTASH_REDIS_REST_URL).toBe(url.UPSTASH_REDIS_REST_URL);
  });
});
