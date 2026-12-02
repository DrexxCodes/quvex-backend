import { describe, expect, it } from 'vitest';
import { parseEnv, resolveAppEnv } from '../src/config/env.js';

const core = {
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
};

import { normalizePrivateKey } from '../src/providers/fcm/index.js';

describe('firebase env', () => {
  it('requires project id, client email and private key in prod', () => {
    expect(() => parseEnv({ APP_ENV: 'prod', ...core } as never)).toThrow(/FIREBASE_CLIENT_EMAIL/);
    expect(() => parseEnv({ APP_ENV: 'prod', ...core } as never)).toThrow(/FIREBASE_PRIVATE_KEY/);
  });
  it('restores newlines in the private key', () => {
    expect(normalizePrivateKey('"-----BEGIN KEY-----\\nabc\\n-----END KEY-----\\n"')).toBe('-----BEGIN KEY-----\nabc\n-----END KEY-----\n');
  });
});

describe('env', () => {
  it('defaults APP_ENV to local and only prod when asked', () => {
    expect(resolveAppEnv(undefined)).toBe('local');
    expect(resolveAppEnv('staging')).toBe('local');
    expect(resolveAppEnv('prod')).toBe('prod');
  });

  it('accepts a minimal local env', () => {
    expect(parseEnv({ APP_ENV: 'local', ...core } as never).PORT).toBe(4000);
  });

  it('requires messaging keys only in prod', () => {
    expect(() => parseEnv({ APP_ENV: 'prod', ...core } as never)).toThrow(/AWS_SES_ACCESS_KEY_ID/);
  });

  it('rejects a short encryption key', () => {
    expect(() => parseEnv({ APP_ENV: 'local', ...core, SECRET_ENCRYPTION_KEY: 'short' } as never)).toThrow(/32 characters/);
  });
});
