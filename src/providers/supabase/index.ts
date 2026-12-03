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
  pool ??= new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 10,
    ssl: pgSsl(config.DATABASE_URL!),
  });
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
