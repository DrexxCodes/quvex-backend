import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

const sqlDir = join(import.meta.dirname, '..', '..', 'sql');

/** Rebuilds the throwaway database: Supabase auth stand-in, then every sql/ file in order, then the Supabase-style grants. */
export async function resetDatabase(client: pg.Client) {
  await client.query('drop schema if exists public cascade; drop schema if exists auth cascade; drop schema if exists extensions cascade; create schema public;');
  await client.query(readFileSync(join(import.meta.dirname, 'auth-stub.sql'), 'utf8'));
  for (const f of readdirSync(sqlDir).filter((n) => /^\d+_.+\.sql$/.test(n)).sort()) {
    await client.query(readFileSync(join(sqlDir, f), 'utf8'));
  }
  await client.query(`
    grant usage on schema public to anon, authenticated;
    grant select on all tables in schema public to anon, authenticated;
  `);
}

/** Run `fn` as a signed-in Supabase user (RLS applies), or as anon when id is null, then roll back. */
export async function asRole<T>(client: pg.Client, id: string | null, fn: () => Promise<T>): Promise<T> {
  await client.query('begin');
  try {
    await client.query(`set local role ${id ? 'authenticated' : 'anon'}`);
    if (id) {
      await client.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`, [id]);
    }
    return await fn();
  } finally {
    await client.query('rollback');
  }
}
