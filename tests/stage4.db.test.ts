/** Database tests for Stage 4: settings seed, secrets lockdown, audit insert-only, review trigger, payments, RLS, repositories. Needs TEST_DATABASE_URL (it DROPS schemas). */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptSecret } from '../src/lib/crypto.js';
import { SETTING_FIELDS } from '../src/modules/settings/registry.js';
import { asRole, resetDatabase } from './helpers/db.js';

const PASS = 'a-very-long-passphrase-for-tests-1234567890';
const url = process.env.TEST_DATABASE_URL;
const U = { admin: 'aaaaaaaa-0000-4000-8000-000000000001', alice: 'aaaaaaaa-0000-4000-8000-000000000002', bob: 'aaaaaaaa-0000-4000-8000-000000000003' };

describe.skipIf(!url)('stage 4 database', () => {
  let client: pg.Client;
  let aliceBiz: string;
  let bobBiz: string;
  let cat: string;
  const mkProduct = async (biz = aliceBiz, status = 'draft') =>
    (await client.query(`insert into public.products (business_id, category_id, title, price_kobo, status) values ($1, $2, 'Tote', 100000, $3) returning id`, [biz, cat, status])).rows[0].id as string;
  const status = async (id: string) => (await client.query('select status, submitted_at, reviewed_at, reviewed_by, rejection_reason from public.products where id = $1', [id])).rows[0];

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await resetDatabase(client);
    await client.query(`insert into auth.users (id, email) values ('${U.admin}', 'admin@x.com'), ('${U.alice}', 'alice@x.com'), ('${U.bob}', 'bob@x.com')`);
    await client.query(`update public.profiles set role = 'admin' where id = '${U.admin}'`);
    aliceBiz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Alice Store', 'alice_store', '0800', 'active') returning id`)).rows[0].id;
    bobBiz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.bob}', 'Bob Store', 'bob_store', '0801', 'active') returning id`)).rows[0].id;
    cat = (await client.query(`insert into public.categories (name, slug) values ('Bags', 'bags') returning id`)).rows[0].id;
    await client.query(`grant select on all tables in schema public to anon, authenticated`);
    process.env.DATABASE_URL = url;
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await client.end();
  });

  describe('settings', () => {
    it('seeds every registry default, so SQL and TypeScript cannot drift', async () => {
      const { SETTING_DEFAULTS, settingKey } = await import('../src/modules/settings/registry.js');
      const { rows } = await client.query('select key, value from public.platform_settings');
      const seeded = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      for (const [field, def] of Object.entries(SETTING_DEFAULTS)) expect(seeded[settingKey(field as never)], field).toEqual(def);
      expect(rows).toHaveLength(Object.keys(SETTING_DEFAULTS).length);
    });
    it('only admins can read them through RLS', async () => {
      const n = (id: string | null) => asRole(client, id, async () => (await client.query('select 1 from public.platform_settings')).rowCount);
      expect(await n(U.admin)).toBe(SETTING_FIELDS.length);
      expect(await n(U.alice)).toBe(0);
      expect(await n(null)).toBe(0);
    });
    it('the repository writes changes and an audit row together', async () => {
      const { settingsRepository: repo } = await import('../src/modules/settings/repository.js');
      await repo.update({ feePercentBps: 800 }, { feePercentBps: { from: 500, to: 800 } }, { id: U.admin, email: 'admin@x.com' });
      expect((await repo.getAll()).find((r) => r.key === 'fee_percent_bps')?.value).toBe(800);
      const a = await client.query(`select actor_email, details from public.audit_logs where action = 'settings.update'`);
      expect(a.rows[0]).toMatchObject({ actor_email: 'admin@x.com', details: { changes: { feePercentBps: { from: 500, to: 800 } } } });
    });
  });

  describe('audit log', () => {
    it('is insert-only, even for the table owner', async () => {
      await expect(client.query(`update public.audit_logs set action = 'a.b'`)).rejects.toThrow();
      await expect(client.query('delete from public.audit_logs')).rejects.toThrow();
    });
    it('checks the action format and shows only to admins', async () => {
      await expect(client.query(`insert into public.audit_logs (action, entity_type) values ('BAD', 'x')`)).rejects.toThrow();
      const n = (id: string) => asRole(client, id, async () => (await client.query('select 1 from public.audit_logs')).rowCount);
      expect(await n(U.admin)).toBeGreaterThan(0);
      expect(await n(U.alice)).toBe(0);
    });
  });

  describe('platform secrets', () => {
    it('are unreadable by signed-in users and anon', async () => {
      const ct = encryptSecret('sk_test_abc', 'paystack_secret_key', PASS);
      await client.query(`insert into public.platform_secrets (name, ciphertext, hint) values ('paystack_secret_key', $1, 'sk_test_••••1234') on conflict do nothing`, [ct]);
      for (const id of [U.admin, U.alice, null]) {
        // The test harness re-grants select on every table, so RLS (enabled, no policies) is what we can observe here: zero rows.
        const rows = await asRole(client, id, async () => (await client.query('select ciphertext from public.platform_secrets')).rowCount).catch(() => 0);
        expect(rows).toBe(0);
      }
    });
    it('the repository upserts, reports meta without ciphertext, and audits names only', async () => {
      const { secretsRepository: repo } = await import('../src/modules/payments/secrets.repository.js');
      const fresh = encryptSecret('sk_test_new', 'paystack_secret_key', PASS);
      await repo.upsertMany([{ name: 'paystack_secret_key', ciphertext: fresh, hint: 'sk_test_••••9999' }], { id: U.admin, email: 'admin@x.com' }, { mode: 'test' });
      expect(await repo.has('paystack_secret_key')).toBe(true);
      expect(await repo.has('paystack_public_key')).toBe(false);
      expect(await repo.getCiphertext('paystack_secret_key')).toBe(fresh);
      expect((await repo.meta())[0]).toMatchObject({ name: 'paystack_secret_key', hint: 'sk_test_••••9999' });
      const a = await client.query(`select details from public.audit_logs where action = 'paystack.keys_update'`);
      expect(JSON.stringify(a.rows)).not.toContain(fresh);
    });
  });

  describe('review trigger', () => {
    it('stamps submitted_at on entering review and clears the old decision', async () => {
      const id = await mkProduct();
      await client.query(`update public.products set status = 'pending_review' where id = $1`, [id]);
      const first = await status(id);
      expect(first.submitted_at).not.toBeNull();
      await client.query(`update public.products set status = 'rejected', rejection_reason = 'Blurry', reviewed_at = now(), reviewed_by = $2 where id = $1`, [id, U.admin]);
      await client.query(`update public.products set status = 'pending_review' where id = $1`, [id]);
      const again = await status(id);
      expect(again).toMatchObject({ status: 'pending_review', reviewed_at: null, reviewed_by: null, rejection_reason: null });
      expect(again.submitted_at.getTime()).toBeGreaterThanOrEqual(first.submitted_at.getTime());
    });
    it('clears a rejection reason when the product goes live again', async () => {
      const id = await mkProduct();
      await client.query(`update public.products set status = 'rejected', rejection_reason = 'Bad' where id = $1`, [id]);
      await client.query(`update public.products set status = 'active' where id = $1`, [id]);
      expect((await status(id)).rejection_reason).toBeNull();
    });
  });

  describe('approval repository', () => {
    it('lists oldest first, filters, counts, and pages by keyset', async () => {
      const { adminProductsRepository: repo } = await import('../src/modules/products/admin.repository.js');
      await client.query(`update public.products set status = 'draft' where status = 'pending_review'`);
      const ids = [await mkProduct(aliceBiz, 'draft'), await mkProduct(bobBiz, 'draft'), await mkProduct(aliceBiz, 'draft')];
      for (const id of ids) await client.query(`update public.products set status = 'pending_review' where id = $1`, [id]);
      expect(await repo.countPending()).toBe(3);
      const p1 = await repo.listPending(2, null);
      expect(p1.rows.map((r) => r.id)).toEqual(ids.slice(0, 2));
      expect(p1.hasMore).toBe(true);
      const last = p1.rows[1]!;
      const p2 = await repo.listPending(2, { v: last.cursorValue, id: last.id });
      expect(p2.rows.map((r) => r.id)).toEqual([ids[2]]);
      expect((await repo.listPending(10, null, '@bob_store')).rows.map((r) => r.id)).toEqual([ids[1]]);
      expect((await repo.listPending(10, null, '100%')).rows).toHaveLength(0);
    });
    it('approves once, records the reviewer and audits; a second decision is refused', async () => {
      const { adminProductsRepository: repo } = await import('../src/modules/products/admin.repository.js');
      const id = await mkProduct();
      await client.query(`update public.products set status = 'pending_review' where id = $1`, [id]);
      const r = await repo.decide(id, { kind: 'approve' }, { id: U.admin, email: 'admin@x.com' });
      expect(r).toMatchObject({ ok: true, status: 'active' });
      expect(await status(id)).toMatchObject({ status: 'active', reviewed_by: U.admin });
      expect((await client.query('select published_at from public.products where id = $1', [id])).rows[0].published_at).not.toBeNull();
      expect(await repo.decide(id, { kind: 'reject', reason: 'Too late' }, { id: U.admin, email: 'admin@x.com' })).toEqual({ ok: false });
      expect((await client.query(`select 1 from public.audit_logs where action = 'product.approve' and entity_id = $1`, [id])).rowCount).toBe(1);
    });
    it('rejects with the reason the seller will read', async () => {
      const { adminProductsRepository: repo } = await import('../src/modules/products/admin.repository.js');
      const id = await mkProduct();
      await client.query(`update public.products set status = 'pending_review' where id = $1`, [id]);
      expect(await repo.decide(id, { kind: 'reject', reason: 'Photos are blurry' }, { id: U.admin, email: 'admin@x.com' })).toMatchObject({ ok: true, status: 'rejected' });
      expect(await status(id)).toMatchObject({ status: 'rejected', rejection_reason: 'Photos are blurry' });
    });
  });

  describe('payments', () => {
    const ref = (n: string) => `upl_${n.padEnd(32, '0')}`;
    it('enforces unique references, positive amounts and the paid-needs-date rule', async () => {
      const { paymentsRepository: repo } = await import('../src/modules/payments/repository.js');
      const id = await mkProduct();
      await repo.insertPending({ reference: ref('a'), amountKobo: 50_000, email: 'alice@x.com', payerId: U.alice, businessId: aliceBiz, productId: id });
      await expect(repo.insertPending({ reference: ref('a'), amountKobo: 50_000, email: 'alice@x.com', payerId: U.alice, businessId: aliceBiz, productId: id })).rejects.toThrow();
      await expect(repo.insertPending({ reference: ref('b'), amountKobo: 0, email: 'alice@x.com', payerId: U.alice, businessId: aliceBiz, productId: id })).rejects.toThrow();
      await expect(client.query(`update public.payments set status = 'paid' where reference = $1`, [ref('a')])).rejects.toThrow(/payments_paid_has_date/);
    });
    it('settle attaches the fee once and is idempotent', async () => {
      const { paymentsRepository: repo } = await import('../src/modules/payments/repository.js');
      const id = await mkProduct();
      await repo.insertPending({ reference: ref('c'), amountKobo: 50_000, email: 'alice@x.com', payerId: U.alice, businessId: aliceBiz, productId: id });
      const first = await repo.settle(ref('c'), 'success');
      expect(first).toMatchObject({ status: 'paid' });
      await repo.settle(ref('c'), 'success');
      const p = await client.query('select upload_payment_id from public.products where id = $1', [id]);
      expect(p.rows[0].upload_payment_id).toBe(first!.id);
      expect((await client.query(`select paid_at from public.payments where reference = $1`, [ref('c')])).rows[0].paid_at).not.toBeNull();
    });
    it('a failed payment cannot later be settled', async () => {
      const { paymentsRepository: repo } = await import('../src/modules/payments/repository.js');
      const id = await mkProduct();
      await repo.insertPending({ reference: ref('d'), amountKobo: 50_000, email: 'alice@x.com', payerId: U.alice, businessId: aliceBiz, productId: id });
      await repo.markFailed(ref('d'), 'abandoned');
      await repo.settle(ref('d'), 'success');
      expect((await repo.findByReference(ref('d')))?.status).toBe('failed');
      expect((await client.query('select upload_payment_id from public.products where id = $1', [id])).rows[0].upload_payment_id).toBeNull();
    });
    it('reuses only an open checkout for the same product and amount', async () => {
      const { paymentsRepository: repo } = await import('../src/modules/payments/repository.js');
      const id = await mkProduct();
      const p = await repo.insertPending({ reference: ref('e'), amountKobo: 50_000, email: 'alice@x.com', payerId: U.alice, businessId: aliceBiz, productId: id });
      expect(await repo.findReusablePending(aliceBiz, id, 50_000, 30)).toBeNull();
      await repo.setAuthorizationUrl(p.id, 'https://checkout.paystack.com/x');
      expect((await repo.findReusablePending(aliceBiz, id, 50_000, 30))?.reference).toBe(ref('e'));
      expect(await repo.findReusablePending(aliceBiz, id, 60_000, 30)).toBeNull();
      expect(await repo.findReusablePending(bobBiz, id, 50_000, 30)).toBeNull();
    });
    it('RLS: owner and admin see a payment, others do not', async () => {
      const n = (id: string | null) => asRole(client, id, async () => (await client.query('select 1 from public.payments where reference = $1', [ref('c')])).rowCount);
      expect(await n(U.alice)).toBe(1);
      expect(await n(U.admin)).toBe(1);
      expect(await n(U.bob)).toBe(0);
      expect(await n(null)).toBe(0);
    });
  });
});
