import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

export type AppEnv = 'local' | 'prod';

/**
 * APP_ENV picks which file loads: `.env.local` or `.env.prod`.
 * Real process env vars always win over file values (so hosts like Render can inject them).
 */
export function resolveAppEnv(raw: string | undefined = process.env.APP_ENV): AppEnv {
  return raw === 'prod' ? 'prod' : 'local';
}

export function loadEnvFile(appEnv: AppEnv = resolveAppEnv(), cwd: string = process.cwd()): string | null {
  const file = resolve(cwd, `.env.${appEnv}`);
  if (!existsSync(file)) return null;
  loadDotenv({ path: file, quiet: true });
  return file;
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.url().optional());

const schema = z
  .object({
    APP_ENV: z.enum(['local', 'prod']).default('local'),
    PORT: z.coerce.number().int().positive().default(4000),
    HOST: z.string().default('0.0.0.0'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    APP_URL: z.url().default('http://localhost:3000'),
    API_URL: z.url().default('http://localhost:4000'),

    SUPABASE_URL: optionalUrl,
    SUPABASE_ANON_KEY: optionalString,
    SUPABASE_SERVICE_ROLE_KEY: optionalString,
    DATABASE_URL: optionalString,
    /** Max Postgres connections this process opens. Supabase's session pooler allows 15 in total across every running copy of the API. */
    DB_POOL_MAX: z.preprocess(emptyToUndefined, z.coerce.number().int().min(2).max(50).default(5)),

    SECRET_ENCRYPTION_KEY: optionalString,

    EMAIL_DOMAIN: optionalString,
    AWS_SES_ACCESS_KEY_ID: optionalString,
    AWS_SES_SECRET_ACCESS_KEY: optionalString,
    AWS_SES_REGION: optionalString,

    FIREBASE_PROJECT_ID: optionalString,
    FIREBASE_CLIENT_EMAIL: optionalString,
    FIREBASE_PRIVATE_KEY: optionalString,

    /** Upstash Redis (REST). Optional: without both, nothing is cached and the app-wide rate limit tightens (see plugins/rate-limit.ts). */
    UPSTASH_REDIS_REST_URL: optionalUrl,
    UPSTASH_REDIS_REST_TOKEN: optionalString,
    /** Requests per minute per IP across the whole app while Redis is not configured (the database is then the only cache). */
    FALLBACK_RATE_LIMIT_MAX: z.preprocess(emptyToUndefined, z.coerce.number().int().min(10).max(10_000).default(100)),
  })
  .superRefine((env, ctx) => {
    // Core wiring is required everywhere except in tests that opt out.
    const core = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'DATABASE_URL'] as const;
    for (const key of core) {
      if (!env[key] && process.env.NODE_ENV !== 'test') {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required` });
      }
    }
    if (env.SECRET_ENCRYPTION_KEY !== undefined && env.SECRET_ENCRYPTION_KEY.length < 32) {
      ctx.addIssue({ code: 'custom', path: ['SECRET_ENCRYPTION_KEY'], message: 'must be at least 32 characters' });
    }
    if (Boolean(env.UPSTASH_REDIS_REST_URL) !== Boolean(env.UPSTASH_REDIS_REST_TOKEN)) {
      const missing = env.UPSTASH_REDIS_REST_URL ? 'UPSTASH_REDIS_REST_TOKEN' : 'UPSTASH_REDIS_REST_URL';
      ctx.addIssue({ code: 'custom', path: [missing], message: `${missing} is required when the other Upstash key is set` });
    }
    // Messaging providers are only mandatory in production.
    if (env.APP_ENV === 'prod') {
      const prodOnly = [
        'SECRET_ENCRYPTION_KEY',
        'EMAIL_DOMAIN',
        'AWS_SES_ACCESS_KEY_ID',
        'AWS_SES_SECRET_ACCESS_KEY',
        'AWS_SES_REGION',
        'FIREBASE_PROJECT_ID',
        'FIREBASE_CLIENT_EMAIL',
        'FIREBASE_PRIVATE_KEY',
      ] as const;
      for (const key of prodOnly) {
        if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required when APP_ENV=prod` });
      }
    }
  });

export type Env = z.infer<typeof schema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment (APP_ENV=${source.APP_ENV ?? 'local'}):\n${lines.join('\n')}`);
  }
  return result.data;
}
