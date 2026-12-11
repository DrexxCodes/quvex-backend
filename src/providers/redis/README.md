# Redis (Upstash)

`redis()` gives the Upstash REST client, or `null` when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are not both set.
Use it through `lib/cache.ts` (`cached(key, ttl, loader)`) rather than directly, so a Redis outage never breaks a request: the loader just runs.

Without Redis nothing is cached and the app-wide rate limit tightens (`FALLBACK_RATE_LIMIT_MAX`, default 100 per minute per IP, instead of 300).
Keys are prefixed `quvex:<APP_ENV>:` so local and prod can share one Upstash database safely.
