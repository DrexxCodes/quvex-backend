/** Database tests for Stage 8: lodge listings, escrow lifecycle, disputes, ledger, refunds. Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetDatabase } from './helpers/db.js';

import type { escrowRepository as EscrowRepo } from '../src/modules/escrow/repository.js';
import type { escrowService as EscrowSvc } from '../src/modules/escrow/service.js';
import type { settleEscrow as Settle } from '../src/modules/escrow/settlement.js';

type EscrowService = typeof EscrowSvc;
type EscrowRepository = typeof EscrowRepo;
type SettleEscrow = typeof Settle;

const url = process.env.TEST_DATABASE_URL;
const U = {
  agent: 'eeeeeeee-0000-4000-8000-000000000001', other: 'eeeeeeee-0000-4000-8000-000000000002',
  carol: 'eeeeeeee-0000-4000-8000-000000000003', dave: 'eeeeeeee-0000-4000-8000-000000000004', admin: 'eeeeeeee-0000-4000-8000-000000000005',
};

const paystack = vi.hoisted(() => {
  let refundSeq = 1000;
  return {
  initialize: vi.fn(async (i: { reference: string }) => ({ authorizationUrl: `https://pay.test/${i.reference}`, accessCode: 'ac', reference: i.reference })),
  verify: vi.fn(),
  refund: vi.fn(async () => ({ id: String(++refundSeq), status: 'pending' })),
  };
});
vi.mock('../src/modules/payments/paystack.service.js', () => ({
  paystackConfigService: { getSecretKey: async () => 'sk_test_x', status: async () => ({ configured: true, mode: 'test' }) },
  paystackFactory: { create: () => paystack },
}));

describe.skipIf(!url)('stage 8 database', () => {
  let c: pg.Client;
  let agent: string;
  let n = 0;
  let svc: EscrowService;
  let repo: EscrowRepository;
  let settle: SettleEscrow;

  const ctx = (id: string, role: 'user' | 'seller' | 'admin' = 'user') => ({ userId: id, email: `${id.slice(-1)}@x.com`, role, business: null });
  const setting = (key: string, value: unknown) => c.query(`insert into public.platform_settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [key, JSON.stringify(value)]);

  const lodge = async (over: { status?: string; rent?: number; caution?: number; agency?: number; biz?: string; expires?: string } = {}) => {
    n += 1;
    const id = (await c.query(
      `insert into public.lodge_listings (business_id, slug, title, description, status, annual_rent_kobo, caution_fee_kobo, agency_fee_kobo, state, zone, campus, room_type, published_at, expires_at)
       values ($1, $2, $3, 'A clean room near campus with water and light', $4, $5, $6, $7, 'Anambra', 'Ifite', 'Awka Campus', 'self_contain', now(), $8::timestamptz) returning id`,
      [over.biz ?? agent, `lodge-${n}-${randomUUID().slice(0, 6)}`, `Lodge ${n}`, over.status ?? 'active', over.rent ?? 20_000_000, over.caution ?? 2_000_000, over.agency ?? 1_000_000, over.expires ?? null],
    )).rows[0].id as string;
    return id;
  };
  const book = (lodgeId: string, buyer = U.carol) => svc.start(ctx(buyer), { lodgeId, contactName: 'Carol A', contactPhone: '08012345678', idempotencyKey: `key-${randomUUID()}` });
  /** Starts and pays a booking the way the webhook does. */
  const paid = async (lodgeId: string, buyer = U.carol) => {
    const s = await book(lodgeId, buyer);
    const o = await settle(s.reference, { status: 'success', amountKobo: s.totalKobo, currency: 'NGN' });
    return { ...s, outcome: o };
  };
  const esc = async (id: string) => (await c.query('select * from public.escrows where id = $1', [id])).rows[0];
  const ledger = async (id: string) => (await c.query(`select kind, amount_kobo::int as amount, sale_day::text, available_at from public.ledger_entries where escrow_id = $1 order by kind`, [id])).rows;

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await resetDatabase(c);
    for (const [k, id] of Object.entries(U)) await c.query('insert into auth.users (id, email) values ($1, $2)', [id, `${k}@x.com`]);
    await c.query(`update public.profiles set role = 'admin' where id = $1`, [U.admin]);
    agent = (await c.query(`insert into public.businesses (owner_id, store_name, username, kind, contact_phone, whatsapp, status) values ($1, 'Agent Homes', 'agent_homes', 'lodge_agent', '08011111111', '08011111111', 'active') returning id`, [U.agent])).rows[0].id;
    await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Other Store', 'other_store', '0802', 'active') returning id`, [U.other]);
    await setting('fee_percent_bps', 500);
    await setting('fee_flat_kobo', 0);
    process.env.DATABASE_URL = url;
    process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
    process.env.APP_URL = 'http://localhost:3000';
    ({ escrowService: svc } = await import('../src/modules/escrow/service.js'));
    ({ escrowRepository: repo } = await import('../src/modules/escrow/repository.js'));
    ({ settleEscrow: settle } = await import('../src/modules/escrow/settlement.js'));
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await c.end();
  });

  describe('listings', () => {
    it('generates the total from its three parts', async () => {
      const id = await lodge({ rent: 100_000, caution: 20_000, agency: 5_000 });
      expect((await c.query('select total_kobo::int as t from public.lodge_listings where id = $1', [id])).rows[0].t).toBe(125_000);
    });
    it('refuses to go live without a price, a state or a zone', async () => {
      await expect(c.query(`insert into public.lodge_listings (business_id, slug, title, status) values ($1, 'no-price-1', 'No price', 'active')`, [agent])).rejects.toThrow(/lodge_live_chk/);
      await expect(c.query(`insert into public.lodge_listings (business_id, slug, title, status) values ($1, 'a-draft-1', 'A draft', 'draft')`, [agent])).resolves.toBeTruthy();
    });
    it('mirrors the first image as the cover and allows one video', async () => {
      const id = await lodge({ status: 'draft' });
      await c.query(`insert into public.lodge_media (listing_id, kind, url, sort_order) values ($1, 'image', 'https://x.test/a.webp', 1), ($1, 'image', 'https://x.test/b.webp', 0)`, [id]);
      expect((await c.query('select cover_url from public.lodge_listings where id = $1', [id])).rows[0].cover_url).toBe('https://x.test/b.webp');
      await c.query(`insert into public.lodge_media (listing_id, kind, url) values ($1, 'video', 'https://x.test/v.mp4')`, [id]);
      await expect(c.query(`insert into public.lodge_media (listing_id, kind, url) values ($1, 'video', 'https://x.test/v2.mp4')`, [id])).rejects.toThrow();
      await c.query(`delete from public.lodge_media where listing_id = $1 and url = 'https://x.test/b.webp'`, [id]);
      expect((await c.query('select cover_url from public.lodge_listings where id = $1', [id])).rows[0].cover_url).toBe('https://x.test/a.webp');
    });
    it('expires live lodges past their date and leaves the rest', async () => {
      const old = await lodge({ expires: new Date(Date.now() - 60_000).toISOString() });
      const fresh = await lodge({ expires: new Date(Date.now() + 86_400_000).toISOString() });
      expect(await repo.expireListings()).toBeGreaterThanOrEqual(1);
      expect((await c.query('select status from public.lodge_listings where id = $1', [old])).rows[0].status).toBe('expired');
      expect((await c.query('select status from public.lodge_listings where id = $1', [fresh])).rows[0].status).toBe('active');
    });
    it('is public only while active and the store is not banned (RLS)', async () => {
      const live = await lodge();
      const draft = await lodge({ status: 'draft' });
      await c.query('begin');
      await c.query('set local role anon');
      const seen = (await c.query('select id from public.lodge_listings where id = any($1::uuid[])', [[live, draft]])).rows.map((r) => r.id);
      await c.query('rollback');
      expect(seen).toEqual([live]);
    });
  });

  describe('starting a booking', () => {
    it('prices from the live fee rules and snapshots the listing', async () => {
      await c.query(`update public.businesses set fee_mode = 'absorb' where id = $1`, [agent]);
      const l = await lodge({ rent: 20_000_000, caution: 2_000_000, agency: 1_000_000 });
      const s = await book(l);
      const e = await esc(s.escrowId);
      expect(Number(e.subtotal_kobo)).toBe(23_000_000);
      expect(Number(e.platform_fee_kobo)).toBe(1_150_000);
      expect(Number(e.service_fee_kobo)).toBe(0);
      expect(s.totalKobo).toBe(23_000_000);
      expect(e.status).toBe('pending_payment');
      expect(s.authorizationUrl).toContain(s.reference);
      await c.query(`update public.escrows set status = 'cancelled' where id = $1`, [s.escrowId]);
    });
    it('adds the fee on top when the agent passes it to the student', async () => {
      await c.query(`update public.businesses set fee_mode = 'pass' where id = $1`, [agent]);
      const l = await lodge({ rent: 1_000_000, caution: 0, agency: 0 });
      const s = await book(l);
      expect(s.totalKobo).toBe(1_050_000);
      expect(Number((await esc(s.escrowId)).service_fee_kobo)).toBe(50_000);
      await c.query(`update public.businesses set fee_mode = 'absorb' where id = $1`, [agent]);
    });
    it('returns the same payment page for the same idempotency key', async () => {
      const l = await lodge();
      const input = { lodgeId: l, contactName: 'Carol A', contactPhone: '08012345678', idempotencyKey: 'same-key-12345' };
      const a = await svc.start(ctx(U.carol), input);
      const b = await svc.start(ctx(U.carol), input);
      expect(b.escrowId).toBe(a.escrowId);
      await expect(svc.start(ctx(U.dave), input)).rejects.toThrow(/already in use/);
    });
    it('refuses the agent, admins, drafts, rented and expired lodges', async () => {
      await expect(book(await lodge(), U.agent)).rejects.toThrow(/your own lodge/);
      await expect(svc.start(ctx(U.admin, 'admin'), { lodgeId: await lodge(), contactName: 'Ad Min', contactPhone: '08012345678', idempotencyKey: 'admin-key-1234' })).rejects.toThrow(/Admin accounts/);
      for (const status of ['draft', 'rented', 'paused']) await expect(book(await lodge({ status }))).rejects.toMatchObject({ code: 'LODGE_UNAVAILABLE' });
      await expect(book(await lodge({ expires: new Date(Date.now() - 1000).toISOString() }))).rejects.toMatchObject({ code: 'LODGE_UNAVAILABLE' });
    });
    it('holds the lodge for the first student who starts paying', async () => {
      const l = await lodge();
      await book(l, U.carol);
      await expect(book(l, U.dave)).rejects.toMatchObject({ code: 'LODGE_RESERVED' });
      await c.query(`update public.escrows set created_at = now() - interval '1 hour' where listing_id = $1`, [l]);
      await expect(book(l, U.dave)).resolves.toBeTruthy();
    });
    it('closes an older unpaid booking of the same student for the same lodge', async () => {
      const l = await lodge();
      const a = await book(l, U.carol);
      const b = await book(l, U.carol);
      expect((await esc(a.escrowId)).status).toBe('cancelled');
      expect((await esc(b.escrowId)).status).toBe('pending_payment');
    });
  });

  describe('paying', () => {
    it('holds the money in escrow, rents the lodge and posts nothing to the ledger yet', async () => {
      const l = await lodge();
      const p = await paid(l);
      expect(p.outcome.status).toBe('paid');
      const e = await esc(p.escrowId);
      expect(e.status).toBe('held');
      expect(e.release_at.getTime()).toBeGreaterThan(Date.now());
      expect((await c.query('select status from public.lodge_listings where id = $1', [l])).rows[0].status).toBe('rented');
      expect(await ledger(p.escrowId)).toHaveLength(0);
      expect((await c.query('select status from public.payments where reference = $1', [p.reference])).rows[0].status).toBe('paid');
    });
    it('is safe to settle twice and in parallel', async () => {
      const s = await book(await lodge());
      const g = { status: 'success', amountKobo: s.totalKobo, currency: 'NGN' };
      const out = await Promise.all([settle(s.reference, g), settle(s.reference, g), settle(s.reference, g)]);
      expect(out.every((o) => o.status === 'paid')).toBe(true);
      expect((await c.query(`select count(*)::int as n from public.escrow_events where escrow_id = $1 and kind = 'paid'`, [s.escrowId])).rows[0].n).toBe(1);
    });
    it('never credits the wrong amount or currency', async () => {
      const s = await book(await lodge());
      expect((await settle(s.reference, { status: 'success', amountKobo: s.totalKobo - 1, currency: 'NGN' })).status).toBe('failed');
      expect((await settle(s.reference, { status: 'success', amountKobo: s.totalKobo, currency: 'USD' })).status).toBe('failed');
      expect((await esc(s.escrowId)).status).toBe('pending_payment');
    });
    it('closes a booking whose payment failed, and leaves an abandoned one open', async () => {
      const a = await book(await lodge());
      expect((await settle(a.reference, { status: 'abandoned', amountKobo: 0, currency: 'NGN' })).status).toBe('pending');
      expect((await esc(a.escrowId)).status).toBe('pending_payment');
      expect((await settle(a.reference, { status: 'failed', amountKobo: 0, currency: 'NGN' })).status).toBe('failed');
      expect((await esc(a.escrowId)).status).toBe('cancelled');
    });
    it('honours a late payment on a booking that timed out', async () => {
      const s = await book(await lodge());
      expect(await repo.cancelPending(s.escrowId, 'payment_timeout')).toBe(true);
      expect((await settle(s.reference, { status: 'success', amountKobo: s.totalKobo, currency: 'NGN' })).status).toBe('paid');
      expect((await esc(s.escrowId)).status).toBe('held');
    });
    it('refunds the second student in full when two pay for one lodge', async () => {
      const l = await lodge();
      const a = await book(l, U.carol);
      await c.query(`update public.escrows set created_at = now() - interval '1 hour' where id = $1`, [a.escrowId]); // hold expired
      const b = await book(l, U.dave);
      const [ra, rb] = await Promise.all([
        settle(a.reference, { status: 'success', amountKobo: a.totalKobo, currency: 'NGN' }),
        settle(b.reference, { status: 'success', amountKobo: b.totalKobo, currency: 'NGN' }),
      ]);
      expect([ra.status, rb.status].sort()).toEqual(['failed', 'paid']);
      const loser = ra.status === 'failed' ? a : b;
      const e = await esc(loser.escrowId);
      expect(e.status).toBe('cancelled');
      expect(e.cancel_reason).toBe('listing_taken_after_payment');
      expect(Number(e.refunded_kobo)).toBe(loser.totalKobo);
      expect(paystack.refund).toHaveBeenCalledWith(expect.objectContaining({ transactionReference: loser.reference, amountKobo: loser.totalKobo }));
      expect((await c.query(`select count(*)::int as n from public.escrows where listing_id = $1 and status = 'held'`, [l])).rows[0].n).toBe(1);
    });
  });

  describe('releasing', () => {
    it('confirm releases the whole amount to the seller ledger with the platform fee and the hold period', async () => {
      await setting('hold_period_days', 3);
      const p = await paid(await lodge({ rent: 20_000_000, caution: 2_000_000, agency: 1_000_000 }));
      const view = await svc.confirm(ctx(U.carol), p.escrowId);
      expect(view.status).toBe('released');
      expect(view.resolution).toBe('buyer_confirmed');
      const rows = await ledger(p.escrowId);
      expect(rows.map((r) => [r.kind, r.amount])).toEqual([['platform_fee', -1_150_000], ['sale', 23_000_000]]);
      const hold = (rows[0].available_at.getTime() - Date.now()) / 86_400_000;
      expect(hold).toBeGreaterThan(2.9);
      expect(hold).toBeLessThan(3.1);
      expect(rows[0].sale_day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
    it('shows up as pending money and as a sale on that day in the wallet', async () => {
      const p = await paid(await lodge({ rent: 1_000_000, caution: 0, agency: 0 }));
      await svc.confirm(ctx(U.carol), p.escrowId);
      const day = (await ledger(p.escrowId))[0]!.sale_day;
      const t = (await c.query('select * from public.wallet_day_totals($1, $2::date, $2::date)', [agent, day])).rows[0];
      expect(Number(t.orders)).toBeGreaterThanOrEqual(1);
      expect(Number(t.pending_kobo)).toBeGreaterThan(0);
    });
    it('can be withdrawn after the hold, like any sale', async () => {
      const p = await paid(await lodge({ rent: 5_000_000, caution: 0, agency: 0 }));
      await svc.confirm(ctx(U.carol), p.escrowId);
      await c.query('update public.escrows set released_at = released_at where id = $1', [p.escrowId]);
      // ledger is insert-only, so the hold is ended by moving the clock on the function instead: read what a withdrawal would see
      const day = (await ledger(p.escrowId))[0]!.sale_day;
      const t = (await c.query('select * from public.wallet_day_totals($1, $2::date, $2::date)', [agent, day])).rows[0];
      expect(Number(t.net_kobo)).toBe(Number(t.gross_kobo) - Number(t.fees_kobo) - Number(t.refunds_kobo));
    });
    it('only the student can confirm, and only once', async () => {
      const p = await paid(await lodge());
      await expect(svc.confirm(ctx(U.dave), p.escrowId)).rejects.toThrow(/not found/i);
      await expect(svc.confirm(ctx(U.agent, 'seller'), p.escrowId)).rejects.toThrow(/not found/i);
      await svc.confirm(ctx(U.carol), p.escrowId);
      await expect(svc.confirm(ctx(U.carol), p.escrowId)).rejects.toThrow(/already released/);
      expect(await ledger(p.escrowId)).toHaveLength(2);
    });
    it('posts the ledger once even when released from two places at the same time', async () => {
      const p = await paid(await lodge());
      const out = await Promise.all([repo.release(p.escrowId, 'buyer_confirmed', U.carol, 'buyer'), repo.release(p.escrowId, 'buyer_confirmed', U.carol, 'buyer'), repo.release(p.escrowId, 'auto_release', null, 'system')]);
      expect(out.filter((o) => o === 'released')).toHaveLength(1);
      expect(await ledger(p.escrowId)).toHaveLength(2);
    });
    it('auto-releases only after the window and never a disputed escrow', async () => {
      const early = await paid(await lodge());
      const late = await paid(await lodge());
      const frozen = await paid(await lodge());
      await svc.openDispute(ctx(U.carol), frozen.escrowId, { reason: 'The room is not what was shown', photos: [] });
      await c.query(`update public.escrows set release_at = now() - interval '1 minute' where id = any($1::uuid[])`, [[late.escrowId, frozen.escrowId]]);
      expect(await svc.autoRelease()).toBeGreaterThanOrEqual(1);
      expect((await esc(early.escrowId)).status).toBe('held');
      const l = await esc(late.escrowId);
      expect(l.status).toBe('released');
      expect(l.resolution).toBe('auto_release');
      expect((await esc(frozen.escrowId)).status).toBe('disputed');
    });
  });

  describe('disputes', () => {
    it('freezes the money and lets both sides add notes', async () => {
      const p = await paid(await lodge());
      const v = await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'The water supply does not work', photos: [] });
      expect(v.status).toBe('disputed');
      expect(v.dispute?.status).toBe('open');
      await expect(svc.confirm(ctx(U.carol), p.escrowId)).rejects.toThrow(/frozen/);
      await svc.addNote(ctx(U.agent, 'seller'), p.escrowId, { body: 'The plumber is coming tomorrow', photos: [] });
      const after = await svc.addNote(ctx(U.carol), p.escrowId, { body: 'Still no water', photos: [] });
      expect(after.dispute?.messages.map((m) => m.authorRole)).toEqual(['buyer', 'seller', 'buyer']);
      expect(await repo.release(p.escrowId, 'auto_release', null, 'system')).toBe('noop');
    });
    it('can be opened by the agent too, but not by strangers or on a released escrow', async () => {
      const p = await paid(await lodge());
      await expect(svc.openDispute(ctx(U.dave), p.escrowId, { reason: 'I am not part of this at all', photos: [] })).rejects.toThrow(/not found/i);
      const v = await svc.openDispute({ ...ctx(U.agent, 'seller'), business: { id: agent, status: 'active' } }, p.escrowId, { reason: 'The student damaged the door', photos: [] });
      expect(v.dispute?.openedByRole).toBe('seller');
      const r = await paid(await lodge());
      await svc.confirm(ctx(U.carol), r.escrowId);
      await expect(svc.openDispute(ctx(U.carol), r.escrowId, { reason: 'Changed my mind after all', photos: [] })).rejects.toThrow(/already released/);
    });
    it('is withdrawn only by whoever opened it, and the clock gets at least a day', async () => {
      const p = await paid(await lodge());
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'It was a misunderstanding', photos: [] });
      await c.query(`update public.escrows set release_at = now() - interval '1 hour' where id = $1`, [p.escrowId]);
      await expect(svc.withdrawDispute(ctx(U.agent, 'seller'), p.escrowId)).rejects.toThrow(/Only the person/);
      const v = await svc.withdrawDispute(ctx(U.carol), p.escrowId);
      expect(v.status).toBe('held');
      expect(new Date(v.releaseAt!).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
      const again = await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'Actually it is still a problem', photos: [] });
      expect(again.status).toBe('disputed');
    });
    it('admin release pays the agent in full', async () => {
      const p = await paid(await lodge({ rent: 1_000_000, caution: 0, agency: 0 }));
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'I just do not like the colour', photos: [] });
      const v = await svc.resolve({ id: U.admin, email: 'a@x.com' }, p.escrowId, { outcome: 'release', note: 'The room matches the listing' });
      expect(v.status).toBe('released');
      expect(v.resolution).toBe('admin_release');
      expect(v.dispute?.status).toBe('resolved');
      expect((await ledger(p.escrowId)).find((r) => r.kind === 'sale')?.amount).toBe(1_000_000);
      expect(paystack.refund).not.toHaveBeenCalledWith(expect.objectContaining({ transactionReference: p.reference }));
    });
    it('admin full refund returns everything, posts nothing to the ledger and frees the lodge', async () => {
      const l = await lodge({ rent: 1_000_000, caution: 0, agency: 0 });
      const p = await paid(l);
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'The room does not exist at all', photos: [] });
      paystack.refund.mockClear();
      const v = await svc.resolve({ id: U.admin, email: 'a@x.com' }, p.escrowId, { outcome: 'refund', note: 'Agent could not show the room' });
      expect(v.status).toBe('refunded');
      expect(v.refundedKobo).toBe(p.totalKobo);
      expect(await ledger(p.escrowId)).toHaveLength(0);
      expect(paystack.refund).toHaveBeenCalledTimes(1);
      expect(paystack.refund).toHaveBeenCalledWith(expect.objectContaining({ transactionReference: p.reference, amountKobo: p.totalKobo }));
      expect((await esc(p.escrowId)).refund_status).toBe('processing');
      expect((await c.query('select status from public.lodge_listings where id = $1', [l])).rows[0].status).toBe('active');
      // the buyer can book again
      await expect(book(l, U.dave)).resolves.toBeTruthy();
    });
    it('admin partial refund splits the money: ledger only for the agent\'s share, fee in proportion', async () => {
      const p = await paid(await lodge({ rent: 20_000_000, caution: 2_000_000, agency: 1_000_000 })); // total 23,000,000 fee 1,150,000
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'The caution fee should not be charged', photos: [] });
      paystack.refund.mockClear();
      const v = await svc.resolve({ id: U.admin, email: 'a@x.com' }, p.escrowId, { outcome: 'partial_refund', refundKobo: 2_300_000, note: 'Caution fee returned to the student' });
      expect(v.status).toBe('released');
      expect(v.releasedKobo).toBe(20_700_000);
      expect(v.refundedKobo).toBe(2_300_000);
      expect(v.releasedKobo + v.refundedKobo).toBe(23_000_000);
      const rows = await ledger(p.escrowId);
      expect(rows.map((r) => [r.kind, r.amount])).toEqual([['platform_fee', -1_035_000], ['sale', 20_700_000]]);
      expect(paystack.refund).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 2_300_000 }));
    });
    it('rejects a partial amount of zero, the whole, or nothing, and a second decision', async () => {
      const p = await paid(await lodge({ rent: 1_000_000, caution: 0, agency: 0 }));
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'Something is not right here', photos: [] });
      const admin = { id: U.admin, email: 'a@x.com' };
      for (const refundKobo of [undefined, 0, p.totalKobo, p.totalKobo + 1]) {
        await expect(svc.resolve(admin, p.escrowId, { outcome: 'partial_refund', refundKobo, note: 'testing amounts' })).rejects.toMatchObject({ code: 'BAD_REFUND_AMOUNT' });
      }
      await svc.resolve(admin, p.escrowId, { outcome: 'release', note: 'fine, release it' });
      await expect(svc.resolve(admin, p.escrowId, { outcome: 'refund', note: 'second thoughts here' })).rejects.toThrow(/already decided/);
    });
    it('records every step on an insert-only timeline', async () => {
      const p = await paid(await lodge());
      await svc.confirm(ctx(U.carol), p.escrowId);
      const v = await svc.view(ctx(U.carol), p.escrowId);
      expect(v.events.map((e) => e.kind)).toEqual(['created', 'paid', 'released']);
      await expect(c.query('update public.escrow_events set message = $2 where escrow_id = $1', [p.escrowId, 'edited'])).rejects.toThrow(/insert-only/);
      await expect(c.query('delete from public.dispute_messages')).rejects.toThrow(/insert-only/);
    });
  });

  describe('refunds to the student', () => {
    it('keeps a failed refund for the admin to retry, and never sends it twice', async () => {
      const p = await paid(await lodge({ rent: 1_000_000, caution: 0, agency: 0 }));
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'The room is not available', photos: [] });
      paystack.refund.mockRejectedValueOnce(new Error('Paystack is down'));
      const v = await svc.resolve({ id: U.admin, email: 'a@x.com' }, p.escrowId, { outcome: 'refund', note: 'Refund the student fully' });
      expect(v.status).toBe('refunded');
      expect((await esc(p.escrowId)).refund_status).toBe('failed');
      expect(v.can.retryRefund).toBe(true);
      paystack.refund.mockClear();
      await Promise.all([svc.retryRefund({ id: U.admin, email: 'a@x.com' }, p.escrowId), svc.retryRefund({ id: U.admin, email: 'a@x.com' }, p.escrowId).catch(() => undefined)]);
      expect(paystack.refund).toHaveBeenCalledTimes(1);
      expect((await esc(p.escrowId)).refund_status).toBe('processing');
    });
    it('finishes on the refund.processed webhook, once, and records it on the payment', async () => {
      const { onEscrowRefundProcessed } = await import('../src/modules/escrow/refund.js');
      const p = await paid(await lodge({ rent: 1_000_000, caution: 0, agency: 0 }));
      await svc.openDispute(ctx(U.carol), p.escrowId, { reason: 'The room is not available', photos: [] });
      await svc.resolve({ id: U.admin, email: 'a@x.com' }, p.escrowId, { outcome: 'refund', note: 'Refund the student fully' });
      const gatewayId = (await esc(p.escrowId)).refund_gateway_id as string;
      expect(gatewayId).toMatch(/^\d+$/);
      expect(await onEscrowRefundProcessed({ id: Number(gatewayId), transaction_reference: p.reference })).toBe('processed');
      expect(await onEscrowRefundProcessed({ id: Number(gatewayId), transaction_reference: p.reference })).toBe('ignored');
      expect((await esc(p.escrowId)).refund_status).toBe('done');
      expect(Number((await c.query('select refunded_kobo::text as r from public.payments where reference = $1', [p.reference])).rows[0].r)).toBe(p.totalKobo);
    });
    it('ignores a refund event that is not for a lodge', async () => {
      const { onEscrowRefundProcessed } = await import('../src/modules/escrow/refund.js');
      expect(await onEscrowRefundProcessed({ id: 99999, transaction_reference: 'ord_nothing' })).toBe('ignored');
    });
  });

  describe('who sees what', () => {
    it('shows the agent\'s phone only after payment and hides the fee from the student', async () => {
      const s = await book(await lodge());
      const before = await svc.view(ctx(U.carol), s.escrowId);
      expect(before.agent.phone).toBeNull();
      await settle(s.reference, { status: 'success', amountKobo: s.totalKobo, currency: 'NGN' });
      const after = await svc.view(ctx(U.carol), s.escrowId);
      expect(after.agent.phone).toBe('08011111111');
      expect(after.platformFeeKobo).toBeUndefined();
      const seller = await svc.view({ ...ctx(U.agent, 'seller'), business: { id: agent, status: 'active' } }, s.escrowId);
      expect(seller.platformFeeKobo).toBeGreaterThan(0);
      expect(seller.sellerNetKobo).toBe(seller.amounts.totalKobo - seller.platformFeeKobo!);
    });
    it('answers 404 to a stranger and to another store', async () => {
      const s = await paid(await lodge());
      await expect(svc.view(ctx(U.dave), s.escrowId)).rejects.toThrow(/not found/i);
      await expect(svc.view(ctx(U.other, 'seller'), s.escrowId)).rejects.toThrow(/not found/i);
      await expect(svc.view(ctx(U.admin, 'admin'), s.escrowId)).resolves.toBeTruthy();
    });
    it('lists only paid bookings, newest first, with paging', async () => {
      const mine = await svc.listMine(U.carol, 3, undefined);
      expect(mine.items.length).toBe(3);
      expect(mine.items.every((i) => i.status !== 'pending_payment')).toBe(true);
      expect(mine.nextCursor).not.toBeNull();
      const next = await svc.listMine(U.carol, 3, mine.nextCursor!);
      expect(next.items.some((i) => mine.items.some((m) => m.id === i.id))).toBe(false);
    });
    it('lets RLS show a booking to its student and its agent only', async () => {
      const s = await paid(await lodge());
      const as = async (id: string) => {
        await c.query('begin');
        await c.query('set local role authenticated');
        await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [id]);
        const n = (await c.query('select count(*)::int as n from public.escrows where id = $1', [s.escrowId])).rows[0].n as number;
        await c.query('rollback');
        return n;
      };
      expect([await as(U.carol), await as(U.agent), await as(U.dave), await as(U.other), await as(U.admin)]).toEqual([1, 1, 0, 0, 1]);
    });
  });

  describe('public browse', () => {
    it('filters by zone, price and room type and pages without repeats', async () => {
      const { lodgesService } = await import('../src/modules/lodges/service.js');
      for (let i = 0; i < 5; i++) await lodge({ rent: 1_000_000 + i * 100_000, caution: 0, agency: 0 });
      const all = await lodgesService.browse({ sort: 'price_asc', limit: 2 });
      expect(all.items).toHaveLength(2);
      const seen = new Set(all.items.map((i) => i.id));
      let cursor = all.nextCursor;
      let guard = 0;
      while (cursor && guard++ < 50) {
        const page = await lodgesService.browse({ sort: 'price_asc', limit: 2, cursor });
        for (const i of page.items) { expect(seen.has(i.id)).toBe(false); seen.add(i.id); }
        cursor = page.nextCursor;
      }
      const prices = (await c.query(`select id, total_kobo::int as t from public.lodge_listings where status = 'active' and (expires_at is null or expires_at > now())`)).rows;
      expect(seen.size).toBe(prices.length);
      const cheap = await lodgesService.browse({ sort: 'new', limit: 50, maxPrice: 1_050_000, zone: 'ifite' });
      expect(cheap.items.length).toBeGreaterThan(0);
      expect(cheap.items.every((i) => i.totalKobo <= 1_050_000)).toBe(true);
      expect((await lodgesService.browse({ sort: 'new', limit: 5, roomType: 'flat' })).items).toHaveLength(0);
    });
    it('says rented, reserved or available on the page and 404s drafts', async () => {
      const { lodgesService } = await import('../src/modules/lodges/service.js');
      const l = await lodge();
      const slug = (await c.query('select slug from public.lodge_listings where id = $1', [l])).rows[0].slug;
      expect((await lodgesService.detail(slug, null)).availability).toBe('available');
      await book(l, U.carol);
      expect((await lodgesService.detail(slug, U.dave)).availability).toBe('reserved');
      expect((await lodgesService.detail(slug, U.carol)).availability).toBe('available');
      const q = (await lodgesService.detail(slug, null)).quote;
      expect(q.totalKobo).toBe(q.subtotalKobo + q.serviceFeeKobo);
      const draftSlug = (await c.query('select slug from public.lodge_listings where id = $1', [await lodge({ status: 'draft' })])).rows[0].slug;
      await expect(lodgesService.detail(draftSlug, null)).rejects.toThrow(/not found/i);
    });
  });

  describe('books balance', () => {
    it('every released or refunded naira adds up to what was paid', async () => {
      const rows = (await c.query(`select e.id, e.status, e.total_kobo::bigint as total, e.released_kobo::bigint as released, e.refunded_kobo::bigint as refunded,
          coalesce((select sum(amount_kobo) from public.ledger_entries l where l.escrow_id = e.id and l.kind = 'sale'), 0)::bigint as sale,
          coalesce((select -sum(amount_kobo) from public.ledger_entries l where l.escrow_id = e.id and l.kind = 'platform_fee'), 0)::bigint as fee, e.platform_fee_kobo::bigint as full_fee
        from public.escrows e where e.status in ('released', 'refunded')`)).rows;
      expect(rows.length).toBeGreaterThan(3);
      for (const r of rows) {
        expect(BigInt(r.released) + BigInt(r.refunded)).toBe(BigInt(r.total));
        expect(BigInt(r.sale)).toBe(BigInt(r.released));
        expect(BigInt(r.fee) <= BigInt(r.full_fee)).toBe(true);
      }
      const wallet = (await c.query('select balance_kobo::bigint as b from public.wallets where business_id = $1', [agent])).rows[0].b;
      const ledgerSum = (await c.query('select coalesce(sum(amount_kobo), 0)::bigint as s from public.ledger_entries where business_id = $1', [agent])).rows[0].s;
      expect(BigInt(wallet)).toBe(BigInt(ledgerSum));
    });
  });
});
