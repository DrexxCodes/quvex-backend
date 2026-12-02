/**
 * Database tests for the SQL files (RLS, role protection, triggers).
 * Runs only when TEST_DATABASE_URL points at a throwaway Postgres. It DROPS the public, auth and extensions schemas.
 *   TEST_DATABASE_URL=postgres://postgres:pw@localhost:5432/quvex_test pnpm test
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { authRepository } from '../src/modules/auth/repository.js';

const url = process.env.TEST_DATABASE_URL;
const sqlDir = join(import.meta.dirname, '..', 'sql');

describe.skipIf(!url)('database: profiles and businesses', () => {
  let client: pg.Client;
  const alice = '11111111-1111-1111-1111-111111111111';
  const bob = '22222222-2222-2222-2222-222222222222';
  const root = '33333333-3333-3333-3333-333333333333';

  /** Run `fn` as a signed-in Supabase user (RLS applies), then roll back. */
  async function asUser<T>(id: string, fn: () => Promise<T>): Promise<T> {
    await client.query('begin');
    try {
      await client.query('set local role authenticated');
      await client.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`, [id]);
      return await fn();
    } finally {
      await client.query('rollback');
    }
  }

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query('drop schema if exists public cascade; drop schema if exists auth cascade; drop schema if exists extensions cascade; create schema public;');
    await client.query(readFileSync(join(import.meta.dirname, 'helpers', 'auth-stub.sql'), 'utf8'));
    for (const f of readdirSync(sqlDir).filter((n) => /^\d+_.+\.sql$/.test(n)).sort()) {
      await client.query(readFileSync(join(sqlDir, f), 'utf8'));
    }
    await client.query(`
      grant usage on schema public to anon, authenticated;
      grant select, update on all tables in schema public to authenticated;
      grant select on public.businesses to anon;
      insert into auth.users (id, email, raw_user_meta_data) values
        ('${alice}', 'Alice@Example.com', '{"full_name":" Alice A ","role":"admin"}'),
        ('${bob}', 'bob@example.com', '{}'),
        ('${root}', 'root@example.com', '{}');
      update public.profiles set role = 'admin' where id = '${root}';
      insert into public.businesses (owner_id, store_name, username, contact_phone, status)
        values ('${alice}', 'Alice Store', 'alice_store', '0800', 'active'),
               ('${bob}', 'Bob Store', 'bob_store', '0801', 'banned');
    `);
  });

  afterAll(async () => {
    await client.end();
  });

  it('creates a profile per auth user and never trusts metadata for the role', async () => {
    const { rows } = await client.query('select email, full_name, role from public.profiles where id = $1', [alice]);
    expect(rows[0]).toEqual({ email: 'Alice@Example.com', full_name: 'Alice A', role: 'user' });
  });

  it('lets a user read only their own profile', async () => {
    const rows = await asUser(alice, async () => (await client.query('select id from public.profiles')).rows);
    expect(rows).toEqual([{ id: alice }]);
  });

  it('lets an admin read every profile', async () => {
    const rows = await asUser(root, async () => (await client.query('select id from public.profiles')).rows);
    expect(rows).toHaveLength(3);
  });

  it('blocks a user from promoting themselves', async () => {
    await expect(
      asUser(alice, () => client.query(`update public.profiles set role = 'admin' where id = $1`, [alice])),
    ).rejects.toThrow(/role can only be changed by the backend/);
  });

  it('allows editing their own name and phone', async () => {
    const res = await asUser(alice, () => client.query(`update public.profiles set full_name = 'New Name' where id = $1 returning full_name`, [alice]));
    expect(res.rows[0].full_name).toBe('New Name');
  });

  it('does not let a user edit someone else', async () => {
    const res = await asUser(alice, () => client.query(`update public.profiles set full_name = 'x' where id = $1`, [bob]));
    expect(res.rowCount).toBe(0);
  });

  it('allows the backend (no JWT claims) to change a role', async () => {
    await client.query('begin');
    await client.query(`update public.profiles set role = 'seller' where id = $1`, [bob]);
    await client.query('rollback');
  });

  it('shows anon only non-banned businesses', async () => {
    await client.query('begin');
    await client.query('set local role anon');
    const { rows } = await client.query('select username from public.businesses');
    await client.query('rollback');
    expect(rows.map((r) => r.username)).toEqual(['alice_store']);
  });

  it('shows a banned owner their own business', async () => {
    const rows = await asUser(bob, async () => (await client.query('select username, status from public.businesses order by username')).rows);
    expect(rows).toEqual([
      { username: 'alice_store', status: 'active' },
      { username: 'bob_store', status: 'banned' },
    ]);
  });

  it('blocks client-side writes to businesses', async () => {
    const res = await asUser(alice, () => client.query(`update public.businesses set status = 'active' where owner_id = $1`, [bob]));
    // the role has the grant (as on Supabase) but no UPDATE policy, so RLS filters every row
    expect(res.rowCount).toBe(0);
  });

  it('enforces unique usernames and a lowercase a-z0-9_ format', async () => {
    await expect(
      client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone) values ($1, 'Dup', 'alice_store', '1')`, [root]),
    ).rejects.toThrow(/duplicate key|businesses_username_key/);
    await expect(
      client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone) values ($1, 'Bad', 'bad name!', '1')`, [root]),
    ).rejects.toThrow(/check constraint/);
    await expect(
      client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone) values ($1, 'Caps', 'CapsName', '1')`, [root]),
    ).rejects.toThrow(/check constraint/);
  });
});

describe.skipIf(!url)('auth repository against Postgres', () => {
  const carol = '44444444-4444-4444-4444-444444444444';
  const admin = '55555555-5555-5555-5555-555555555555';
  let repo: typeof authRepository;
  let close: () => Promise<void>;
  let client: pg.Client;

  const input = { storeName: 'Carol Gadgets', username: 'carol_gadgets', kind: 'merchant' as const, contactPhone: '08012345678' };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(`insert into auth.users (id, email) values ('${carol}', 'carol@example.com'), ('${admin}', 'adm@example.com') on conflict do nothing`);
    await client.query(`update public.profiles set role = 'admin' where id = '${admin}'`);
    ({ authRepository: repo } = await import('../src/modules/auth/repository.js'));
    ({ closeDb: close } = await import('../src/providers/supabase/index.js'));
  });
  afterAll(async () => {
    await close();
    await client.end();
  });

  it('loads a plain user context with no business', async () => {
    expect(await repo.loadContext(carol)).toEqual({ userId: carol, email: 'carol@example.com', role: 'user', business: null });
    expect(await repo.loadContext('99999999-9999-9999-9999-999999999999')).toBeNull();
  });

  it('onboards: creates a pending business and promotes the role atomically', async () => {
    const res = await repo.createBusiness(carol, input);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.business).toMatchObject({ username: 'carol_gadgets', status: 'pending', kind: 'merchant', ownerId: carol });
    const ctx = await repo.loadContext(carol);
    expect(ctx?.role).toBe('seller');
    expect(ctx?.business?.status).toBe('pending');
  });

  it('refuses a second business, a taken username and admin accounts', async () => {
    expect(await repo.createBusiness(carol, { ...input, username: 'another_one' })).toEqual({ ok: false, reason: 'has_business' });
    expect(await repo.createBusiness(admin, { ...input, username: 'carol_gadgets' })).toEqual({ ok: false, reason: 'admin' });
    expect(await repo.usernameTaken('carol_gadgets')).toBe(true);
    expect(await repo.usernameTaken('nobody_has_this')).toBe(false);
  });

  it('rolls back the role change when the username collides', async () => {
    const dave = '66666666-6666-6666-6666-666666666666';
    await client.query(`insert into auth.users (id, email) values ('${dave}', 'dave@example.com')`);
    expect(await repo.createBusiness(dave, { ...input, storeName: 'Dave', username: 'carol_gadgets' })).toEqual({ ok: false, reason: 'username_taken' });
    expect((await repo.loadContext(dave))?.role).toBe('user');
  });

  it('updates only the fields sent', async () => {
    await repo.updateProfile(carol, { fullName: 'Carol C' });
    const p = await repo.updateProfile(carol, { phone: '0800000000' });
    expect(p).toMatchObject({ fullName: 'Carol C', phone: '0800000000' });
    expect((await repo.updateProfile(carol, { phone: null }))?.phone).toBeNull();
  });
});
