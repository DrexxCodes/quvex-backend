import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import pg from 'pg';
import { config } from '../../config/index.js';
import { pgSsl } from '../../lib/pg-config.js';

let admin: SupabaseClient | undefined;
let pool: pg.Pool | undefined;

/** Service-role client. Backend only, never expose to the browser. Bypasses RLS. */
export function supabaseAdmin(): SupabaseClient {
  admin ??= createClient(config.SUPABASE_URL!, config.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return admin;
}

/** Shared Postgres pool for SQL functions (atomic stock, ledger, wallet calendar). */
export function db(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config.DATABASE_URL,
      // Supabase's session pooler allows 15 clients in total (pool_size), shared by every copy of the API
      // (local dev, Render, scripts). Stay well under it; extra queries wait in line instead of failing.
      max: config.DB_POOL_MAX,
      // give idle connections back to the pooler quickly so a restarted or second instance can use them
      idleTimeoutMillis: 10_000,
      // wait in line for a free connection, but never forever
      connectionTimeoutMillis: 20_000,
      ssl: pgSsl(config.DATABASE_URL!),
    });
    // an idle client dropped by the pooler must not crash the process
    pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  }
  return pool;
}

export async function closeDb() {
  await pool?.end();
  pool = undefined;
}

/** Verifies a Supabase access token and returns the user id, or null when it is invalid or expired. */
export async function verifyAccessToken(token: string): Promise<{ id: string } | null> {
  const { data, error } = await supabaseAdmin().auth.getUser(token);
  if (error || !data.user) return null;
  return { id: data.user.id };
}
