/** Database tests for Stage 10: notification triggers and outbox, store moderation, report takedowns, audit viewer. Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { moderationService as ModerationSvc } from '../src/modules/moderation/service.js';
import type { notificationsRepository as NotificationsRepo } from '../src/modules/notifications/repository.js';
import type { notificationsService as NotificationsSvc } from '../src/modules/notifications/service.js';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const U = { seller: 'aaaaaaaa-0000-4000-8000-000000000001', buyer: 'aaaaaaaa-0000-4000-8000-000000000002', admin: 'aaaaaaaa-0000-4000-8000-000000000003', other: 'aaaaaaaa-0000-4000-8000-000000000004' };
const admin = { id: U.admin, email: 'admin@x.com' };

const mailer = vi.hoisted(() => ({ send: vi.fn(async () => undefined) }));
const pushMock = vi.hoisted(() => ({ send: vi.fn(async () => ({ sent: 1, dead: [] as string[] })) }));
vi.mock('../src/providers/ses/index.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), mailer }));
vi.mock('../src/providers/fcm/index.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), push: pushMock }));

describe.skipIf(!url)('stage 10 database', () => {
  let c: pg.Client;
  let n = 0;
  let biz: string;
  let moderation: typeof ModerationSvc;
  let notifications: typeof NotificationsSvc;
  let nrepo: typeof NotificationsRepo;

  const mine = async (user: string, kind?: string) => (await c.query('select * from public.notifications where user_id = $1 and ($2::text is null or kind = $2) order by created_at, id', [user, kind ?? null])).rows;
  const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as never;

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await resetDatabase(c);
    for (const [k, id] of Object.entries(U)) await c.query('insert into auth.users (id, email) values ($1, $2)', [id, `${k}@x.com`]);
    await c.query(`update public.profiles set role = 'admin' where id = $1`, [U.admin]);
    process.env.DATABASE_URL = url;
    process.env.SUPABASE_URL = 'https://proj.supabase.co';
    process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
    process.env.APP_URL = 'http://localhost:3000';
    ({ moderationService: moderation } = await import('../src/modules/moderation/service.js'));
    ({ notificationsService: notifications } = await import('../src/modules/notifications/service.js'));
    ({ notificationsRepository: nrepo } = await import('../src/modules/notifications/repository.js'));
    const { authRepository } = await import('../src/modules/auth/repository.js');
    const r = await authRepository.createBusiness(U.seller, { storeName: 'Ada Wares', username: 'ada_wares', kind: 'merchant', contactPhone: '08011111111', whatsapp: '08011111111' });
    if (!r.ok) throw new Error(r.reason);
    biz = r.business.id;
    await c.query(`update public.businesses set status = 'active', badge = 'merchant' where id = $1`, [biz]);
    await c.query('delete from public.notifications');
  });
  afterAll(async () => { await c.end(); });

  describe('queue_notification', () => {
    it('stores one row per dedupe key and never twice', async () => {
      const q = () => c.query(`select public.queue_notification($1, 'test_kind', 'Hello', 'Body', '/dashboard', '{}'::jsonb, 'dk:1') as id`, [U.buyer]);
      const a = (await q()).rows[0].id;
      const b = (await q()).rows[0].id;
      expect(a).toBeTruthy();
      expect(b).toBeNull();
      expect(await mine(U.buyer, 'test_kind')).toHaveLength(1);
    });
    it('skips push for a guest and keeps the address', async () => {
      await c.query(`select public.queue_notification(null, 'guest_kind', 'Hi', 'Body', null, '{}'::jsonb, 'dk:g', true, true, 'guest@x.com')`);
      const r = (await c.query(`select * from public.notifications where kind = 'guest_kind'`)).rows[0];
      expect(r.email).toBe('guest@x.com');
      expect(r.push_status).toBe('skipped');
      expect(r.email_status).toBe('pending');
    });
    it('refuses a link that is not an in-app path', async () => {
      await expect(c.query(`select public.queue_notification($1, 'bad', 'x', 'y', 'https://evil.test', '{}'::jsonb, 'dk:bad')`, [U.buyer])).rejects.toThrow();
    });
  });

  describe('store status', () => {
    it('suspends, tells the owner, audits, and still lets orders in', async () => {
      const res = await moderation.move(biz, { to: 'suspended', reason: 'Selling fake goods', durationDays: 7, blockPublishing: true }, admin);
      expect(res.business).toMatchObject({ status: 'suspended', statusReason: 'Selling fake goods', blockPublishing: true });
      expect(res.business.suspendedUntil).not.toBeNull();
      const n1 = await mine(U.seller, 'business_suspended');
      expect(n1).toHaveLength(1);
      expect(n1[0].body).toContain('Selling fake goods');
      const a = (await c.query(`select * from public.audit_logs where action = 'business.suspend' and entity_id = $1`, [biz])).rows;
      expect(a).toHaveLength(1);
      expect(a[0].actor_email).toBe('admin@x.com');
      expect(a[0].details.reason).toBe('Selling fake goods');
    });
    it('cannot approve or suspend a store in the wrong state', async () => {
      await expect(moderation.move(biz, { to: 'active' }, admin)).rejects.toThrow(/waiting for approval/);
    });
    it('restores to active and tells the owner', async () => {
      const res = await moderation.move(biz, { to: 'restore' }, admin);
      expect(res.business).toMatchObject({ status: 'active', statusReason: null, suspendedUntil: null, blockPublishing: false });
      expect(await mine(U.seller, 'business_restored')).toHaveLength(1);
    });
    it('bans, refuses a suspend on a banned store, and restores', async () => {
      await moderation.move(biz, { to: 'banned', reason: 'Fraud' }, admin);
      expect(await mine(U.seller, 'business_banned')).toHaveLength(1);
      await expect(moderation.move(biz, { to: 'suspended', reason: 'x y z', durationDays: null, blockPublishing: false }, admin)).rejects.toThrow(/banned/);
      await expect(moderation.move(biz, { to: 'banned', reason: 'Again' }, admin)).rejects.toThrow(/already banned/);
      await moderation.move(biz, { to: 'restore' }, admin);
    });
    it('restores a store that never passed ID approval back to pending when KYC is required', async () => {
      await c.query(`insert into public.platform_settings (key, value) values ('kyc_required_sellers', 'true'::jsonb) on conflict (key) do update set value = excluded.value`);
      await c.query(`update public.businesses set badge = null where id = $1`, [biz]);
      await moderation.move(biz, { to: 'banned', reason: 'Test' }, admin);
      const res = await moderation.move(biz, { to: 'restore' }, admin);
      expect(res.business.status).toBe('pending');
      const ok = await moderation.move(biz, { to: 'active' }, admin);
      expect(ok.business.status).toBe('active');
      expect(await mine(U.seller, 'business_approved')).toHaveLength(1);
      await c.query(`update public.businesses set badge = 'merchant' where id = $1`, [biz]);
    });
    it('lifts an expired suspension by itself and audits it with no actor', async () => {
      await moderation.move(biz, { to: 'suspended', reason: 'Short one', durationDays: 1, blockPublishing: false }, admin);
      await c.query(`update public.businesses set suspended_until = now() - interval '1 minute' where id = $1`, [biz]);
      const { rows } = await c.query('select public.lift_expired_suspensions() as n');
      expect(rows[0].n).toBe(1);
      expect((await c.query('select status from public.businesses where id = $1', [biz])).rows[0].status).toBe('active');
      const a = (await c.query(`select actor_id from public.audit_logs where action = 'business.suspension_expired' and entity_id = $1`, [biz])).rows;
      expect(a).toHaveLength(1);
      expect(a[0].actor_id).toBeNull();
      expect((await c.query('select public.lift_expired_suspensions() as n')).rows[0].n).toBe(0);
    });
    it('lists and searches stores, and shows history', async () => {
      const list = await moderation.businesses({ q: 'ada_wares', limit: 10 });
      expect(list.items).toHaveLength(1);
      expect(list.items[0]!.ownerEmail).toBe('seller@x.com');
      expect((await moderation.businesses({ status: 'banned', limit: 10 })).items).toHaveLength(0);
      expect((await moderation.businesses({ q: '%', limit: 10 })).items).toHaveLength(0);
      const d = await moderation.business(biz);
      expect(d.history.length).toBeGreaterThan(3);
      await expect(moderation.business(randomUUID())).rejects.toThrow(/not found/);
    });
  });

  describe('notification triggers', () => {
    const order = async (buyerId: string | null) => {
      n += 1;
      const pay = (await c.query(`insert into public.payments (reference, purpose, status, amount_kobo, email, paid_at) values ($1, 'upload_fee', 'paid', 500000, 'b@x.com', now()) returning id`, [`ref_s10_${n}_${randomUUID().slice(0, 8)}`])).rows[0].id;
      const co = (await c.query(
        `insert into public.checkouts (payment_id, status, contact_name, contact_email, contact_phone, delivery_address, delivery_city, delivery_state, subtotal_kobo, total_kobo, paid_at)
         values ($1, 'paid', 'Buyer', 'b@x.com', '08000000000', '12 Test Street', 'Awka', 'Anambra', 500000, 500000, now()) returning id`, [pay])).rows[0].id;
      const o = (await c.query(
        `insert into public.orders (order_number, checkout_id, business_id, buyer_id, buyer_email, status, subtotal_kobo, total_kobo, platform_fee_kobo, paid_at)
         values ($1, $2, $3, $4, 'b@x.com', 'paid', 500000, 500000, 25000, now()) returning id`, [`QVX-S10${n}${Math.random().toString(36).slice(2, 6)}`, co, biz, buyerId])).rows[0];
      return { id: o.id as string, checkoutId: co as string };
    };
    const event = (orderId: string, kind: string, actorRole: string | null = 'system') => c.query(`insert into public.order_events (order_id, kind, message, actor_role) values ($1, $2, 'm', $3)`, [orderId, kind, actorRole]);

    it('tells the buyer and the seller when an order is paid', async () => {
      const o = await order(U.buyer);
      await event(o.id, 'paid');
      const b = (await mine(U.buyer, 'order_confirmed'))[0];
      expect(b.title).toBeTruthy();
      expect(b.body).toContain('₦5,000');
      expect(b.link).toBe(`/orders/${o.id}`);
      expect(b.data.audience).toBe('buyer');
      expect(b.email_status).toBe('pending');
      const s = (await mine(U.seller, 'order_new'))[0];
      expect(s.link).toBe('/dashboard/orders');
      expect(s.data.audience).toBe('seller');
    });
    it('is idempotent per event and silent for kinds nobody needs', async () => {
      const o = await order(U.buyer);
      await event(o.id, 'paid');
      await event(o.id, 'created');
      await event(o.id, 'note_added');
      const total = (await c.query(`select count(*)::int as n from public.notifications where data->>'orderId' = $1`, [o.id])).rows[0].n;
      expect(total).toBe(2);
    });
    it('emails a guest by address only and carries no push', async () => {
      const o = await order(null);
      await event(o.id, 'order_shipped');
      const g = (await c.query(`select * from public.notifications where user_id is null and data->>'orderId' = $1`, [o.id])).rows;
      expect(g).toHaveLength(1);
      expect(g[0].email).toBe('b@x.com');
      expect(g[0].push_status).toBe('skipped');
      expect(g[0].link).toBeNull();
    });
    it('does not tell a buyer about their own refund request, but tells the seller', async () => {
      const o = await order(U.buyer);
      await event(o.id, 'refund_requested', 'buyer');
      expect((await c.query(`select user_id from public.notifications where data->>'orderId' = $1`, [o.id])).rows.map((r) => r.user_id)).toEqual([U.seller]);
    });
    it('tells every admin when a refund is escalated', async () => {
      const o = await order(U.buyer);
      await event(o.id, 'refund_escalated', 'system');
      expect((await c.query(`select user_id from public.notifications where kind = 'admin_refund_escalated' and data->>'orderId' = $1`, [o.id])).rows.map((r) => r.user_id)).toEqual([U.admin]);
    });
  });

  describe('delivery outbox', () => {
    it('sends email and push, marks them sent, and leaves nothing due', async () => {
      await c.query('delete from public.notifications');
      await nrepo.registerDevice(U.buyer, 'tok_' + 'a'.repeat(30), 'web', 'jest');
      await c.query(`select public.queue_notification($1, 'order_shipped', 'On its way', 'Your order shipped', '/orders/x', '{"audience":"buyer","storeName":"Ada Wares"}'::jsonb, 'out:1')`, [U.buyer]);
      mailer.send.mockClear();
      pushMock.send.mockClear();
      expect(await notifications.dispatch(log)).toBe(2);
      expect(mailer.send).toHaveBeenCalledTimes(1);
      const mail = (mailer.send.mock.calls[0] as unknown as [{ to: string; store?: string; subject: string; html: string }])[0];
      expect(mail.to).toBe('buyer@x.com');
      expect(mail.store).toBe('Ada Wares');
      expect(mail.html).toContain('http://localhost:3000/orders/x');
      expect(pushMock.send).toHaveBeenCalledTimes(1);
      const r = (await c.query(`select * from public.notifications where dedupe_key = 'out:1'`)).rows[0];
      expect(r.email_status).toBe('sent');
      expect(r.push_status).toBe('sent');
      expect(await notifications.dispatch(log)).toBe(0);
    });
    it('retries a transient email failure later, then gives up after the last attempt', async () => {
      await c.query('delete from public.notifications');
      await c.query(`select public.queue_notification($1, 'k', 'T', 'B', null, '{}'::jsonb, 'out:2', true, false)`, [U.buyer]);
      const { MailError } = await import('../src/providers/ses/index.js');
      mailer.send.mockRejectedValue(new MailError('SES: throttled', true));
      await notifications.dispatch(log);
      let r = (await c.query(`select * from public.notifications where dedupe_key = 'out:2'`)).rows[0];
      expect(r.email_status).toBe('pending');
      expect(r.email_attempts).toBe(1);
      expect(r.email_error).toContain('throttled');
      expect(new Date(r.email_next_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
      expect(await notifications.dispatch(log)).toBe(0); // backoff not over
      await c.query(`update public.notifications set email_attempts = 5, email_next_at = now() where dedupe_key = 'out:2'`);
      await notifications.dispatch(log);
      r = (await c.query(`select * from public.notifications where dedupe_key = 'out:2'`)).rows[0];
      expect(r.email_status).toBe('failed');
      mailer.send.mockResolvedValue(undefined);
    });
    it('fails a permanent email error at once', async () => {
      await c.query('delete from public.notifications');
      await c.query(`select public.queue_notification($1, 'k', 'T', 'B', null, '{}'::jsonb, 'out:3', true, false)`, [U.buyer]);
      const { MailError } = await import('../src/providers/ses/index.js');
      mailer.send.mockRejectedValueOnce(new MailError('SES: rejected', false));
      await notifications.dispatch(log);
      expect((await c.query(`select email_status from public.notifications where dedupe_key = 'out:3'`)).rows[0].email_status).toBe('failed');
    });
    it('holds a claimed row so a second worker cannot take it', async () => {
      await c.query('delete from public.notifications');
      await c.query(`select public.queue_notification($1, 'k', 'T', 'B', null, '{}'::jsonb, 'out:4', true, false)`, [U.buyer]);
      expect(await nrepo.claimDue(10)).toHaveLength(1);
      expect(await nrepo.claimDue(10)).toHaveLength(0);
    });
    it('skips push when the person has no device, and deletes dead tokens', async () => {
      await c.query('delete from public.notifications');
      await c.query(`select public.queue_notification($1, 'k', 'T', 'B', null, '{}'::jsonb, 'out:5', false, true)`, [U.other]);
      await notifications.dispatch(log);
      expect((await c.query(`select push_status from public.notifications where dedupe_key = 'out:5'`)).rows[0].push_status).toBe('skipped');
      const dead = 'dead_' + 'b'.repeat(30);
      await nrepo.registerDevice(U.other, dead, 'web', null);
      pushMock.send.mockResolvedValueOnce({ sent: 0, dead: [dead] });
      await c.query(`select public.queue_notification($1, 'k', 'T', 'B', null, '{}'::jsonb, 'out:6', false, true)`, [U.other]);
      await notifications.dispatch(log);
      expect(await nrepo.tokensOf(U.other)).toEqual([]);
    });
    it('gives a token to whoever registered it last', async () => {
      const t = 'shared_' + 'c'.repeat(30);
      await nrepo.registerDevice(U.buyer, t, 'web', null);
      await nrepo.registerDevice(U.seller, t, 'web', null);
      expect(await nrepo.tokensOf(U.buyer)).not.toContain(t);
      expect(await nrepo.tokensOf(U.seller)).toContain(t);
    });
  });

  describe('inbox', () => {
    it('lists newest first with a cursor, counts unread, and only marks my own as read', async () => {
      await c.query('delete from public.notifications');
      for (let i = 0; i < 5; i++) await c.query(`select public.queue_notification($1, 'k', $2, 'B', null, '{}'::jsonb, $3, false, false)`, [U.buyer, `N${i}`, `in:${i}`]);
      await c.query(`select public.queue_notification($1, 'k', 'Theirs', 'B', null, '{}'::jsonb, 'in:x', false, false)`, [U.seller]);
      const p1 = await notifications.list(U.buyer, { limit: 3, unread: false });
      expect(p1.items).toHaveLength(3);
      expect(p1.unread).toBe(5);
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await notifications.list(U.buyer, { limit: 3, unread: false, cursor: p1.nextCursor! });
      expect(p2.items).toHaveLength(2);
      expect(p2.nextCursor).toBeNull();
      expect(new Set([...p1.items, ...p2.items].map((i) => i.id)).size).toBe(5);
      const theirs = (await mine(U.seller, 'k'))[0].id;
      await notifications.markRead(U.buyer, { ids: [theirs, p1.items[0]!.id] });
      expect((await notifications.unread(U.buyer)).unread).toBe(4);
      expect((await mine(U.seller, 'k'))[0].read_at).toBeNull();
      await notifications.markRead(U.buyer, { all: true });
      expect((await notifications.unread(U.buyer)).unread).toBe(0);
      expect((await notifications.list(U.buyer, { limit: 10, unread: true })).items).toHaveLength(0);
    });
    it('lets a person read only their own rows through row level security', async () => {
      const { asRole } = await import('./helpers/db.js');
      await c.query(`select public.queue_notification($1, 'k', 'Mine', 'B', null, '{}'::jsonb, 'rls:1', false, false)`, [U.seller]);
      const rows = await asRole(c, U.buyer, async () => (await c.query('select user_id from public.notifications')).rows);
      expect(rows.every((r) => r.user_id === U.buyer)).toBe(true);
      expect((await asRole(c, U.buyer, () => c.query('select * from public.device_tokens'))).rows).toHaveLength(0);
    });
    it('purges old read rows only', async () => {
      await c.query('delete from public.notifications');
      await c.query(`select public.queue_notification($1, 'k', 'Old read', 'B', null, '{}'::jsonb, 'pg:1', false, false)`, [U.buyer]);
      await c.query(`select public.queue_notification($1, 'k', 'Old unread', 'B', null, '{}'::jsonb, 'pg:2', false, false)`, [U.buyer]);
      await c.query(`update public.notifications set created_at = now() - interval '200 days', read_at = case when dedupe_key = 'pg:1' then now() - interval '199 days' end`);
      expect(await nrepo.purge(90)).toBe(1);
      expect((await mine(U.buyer)).map((r) => r.dedupe_key)).toEqual(['pg:2']);
    });
  });

  describe('reports', () => {
    let product: string;
    let lodge: string;
    let post: string;
    const report = async (type: string, id: string, by: string, reason = 'scam') => (await c.query(`insert into public.reports (target_type, target_id, reporter_id, reason) values ($1, $2, $3, $4) returning id`, [type, id, by, reason])).rows[0].id as string;

    beforeAll(async () => {
      const cat = (await c.query(`insert into public.categories (name, slug) values ('Phones', 'phones') returning id`)).rows[0].id;
      product = (await c.query(`insert into public.products (business_id, category_id, title, price_kobo, status) values ($1, $2, 'Fake phone', 100000, 'active') returning id`, [biz, cat])).rows[0].id;
      lodge = (await c.query(`insert into public.lodge_listings (business_id, slug, title, description, status, annual_rent_kobo, state, zone, published_at, expires_at) values ($1, 'rpt-lodge', 'Reported lodge', 'A clean room near campus with water', 'active', 20000000, 'Anambra', 'Ifite', now(), now() + interval '30 days') returning id`, [biz])).rows[0].id;
      const zone = (await c.query(`select id from public.locations where kind = 'zone' limit 1`)).rows[0].id;
      post = (await c.query(`insert into public.roommate_posts (author_id, status, zone_id, apartment_area, move_in_date, own_gender, preferred_gender, rent_split_kobo, apartment_paid, contact_phone) values ($1, 'active', $2, 'Ifite junction', current_date + 30, 'female', 'any', 8000000, true, '08012345678') returning id`, [U.other, zone])).rows[0].id;
    });

    it('queues, filters and labels reports with the owner', async () => {
      await report('product', product, U.buyer);
      await report('product', product, U.other, 'fake');
      await report('lodge', lodge, U.buyer);
      await report('roommate_post', post, U.buyer);
      await report('seller', biz, U.buyer, 'abuse');
      const all = await moderation.reports({ status: 'open', limit: 20 });
      expect(all.items).toHaveLength(5);
      const p = all.items.find((i) => i.targetType === 'product')!;
      expect(p).toMatchObject({ targetLabel: 'Fake phone', targetStatus: 'active', ownerLabel: 'Ada Wares', openOnTarget: 2 });
      expect((await moderation.reports({ status: 'open', targetType: 'lodge', limit: 20 })).items).toHaveLength(1);
      expect((await moderation.business(biz)).business.openReports).toBe(4);
    });
    it('needs a reason for a takedown (checked at the route), dismisses and closes every report on the target', async () => {
      const lodgeReport = (await moderation.reports({ status: 'open', targetType: 'lodge', limit: 5 })).items[0]!;
      const out = await moderation.handleReport(lodgeReport.id, { action: 'dismiss', note: 'Looks fine' }, admin);
      expect(out).toMatchObject({ closed: 1, tookDown: false });
      expect((await c.query('select status from public.lodge_listings where id = $1', [lodge])).rows[0].status).toBe('active');
      await expect(moderation.handleReport(lodgeReport.id, { action: 'dismiss' }, admin)).rejects.toThrow(/already handled/);
      expect((await mine(U.buyer, 'report_reviewed')).length).toBeGreaterThan(0);
    });
    it('takes a product down, closes both reports, tells the owner with the reason, and audits', async () => {
      const rep = (await moderation.reports({ status: 'open', targetType: 'product', limit: 5 })).items[0]!;
      const out = await moderation.handleReport(rep.id, { action: 'takedown', note: 'Counterfeit item' }, admin);
      expect(out).toMatchObject({ closed: 2, tookDown: true });
      const p = (await c.query('select status, rejection_reason from public.products where id = $1', [product])).rows[0];
      expect(p).toEqual({ status: 'rejected', rejection_reason: 'Counterfeit item' });
      const nn = await mine(U.seller, 'listing_taken_down');
      expect(nn).toHaveLength(1);
      expect(nn[0].body).toContain('Counterfeit item');
      expect((await c.query(`select details from public.audit_logs where action = 'report.takedown'`)).rows[0].details).toMatchObject({ targetType: 'product', tookDown: true });
    });
    it('removes a roommate post and tells its author', async () => {
      const rep = (await moderation.reports({ status: 'open', targetType: 'roommate_post', limit: 5 })).items[0]!;
      await moderation.handleReport(rep.id, { action: 'takedown', note: 'Not a real room' }, admin);
      expect((await c.query('select status, rejection_reason from public.roommate_posts where id = $1', [post])).rows[0]).toEqual({ status: 'removed', rejection_reason: 'Not a real room' });
      expect(await mine(U.other, 'listing_taken_down')).toHaveLength(1);
    });
    it('only marks a store report as handled and leaves the store alone', async () => {
      const rep = (await moderation.reports({ status: 'open', targetType: 'seller', limit: 5 })).items[0]!;
      const out = await moderation.handleReport(rep.id, { action: 'takedown', note: 'Handled by suspension' }, admin);
      expect(out.tookDown).toBe(false);
      expect((await c.query('select status from public.businesses where id = $1', [biz])).rows[0].status).toBe('active');
      expect((await moderation.reports({ status: 'open', limit: 20 })).items).toHaveLength(0);
      expect((await moderation.reports({ status: 'actioned', limit: 20 })).items.length).toBeGreaterThan(0);
    });
  });

  describe('audit viewer', () => {
    it('filters by area, actor, entity and text, and pages', async () => {
      const all = await moderation.audit({ limit: 50 });
      expect(all.areas).toEqual(expect.arrayContaining(['business', 'report']));
      expect((await moderation.audit({ area: 'report', limit: 50 })).items.every((i) => i.action.startsWith('report.'))).toBe(true);
      expect((await moderation.audit({ area: 'rep', limit: 50 })).items).toHaveLength(0);
      expect((await moderation.audit({ entityType: 'business', entityId: biz, limit: 50 })).items.length).toBeGreaterThan(3);
      expect((await moderation.audit({ actor: 'ADMIN@x', limit: 50 })).items.length).toBeGreaterThan(0);
      expect((await moderation.audit({ q: 'Counterfeit', limit: 50 })).items).toHaveLength(1);
      expect((await moderation.audit({ q: '100%', limit: 50 })).items).toHaveLength(0);
      expect((await moderation.audit({ from: new Date(Date.now() + 86_400_000).toISOString(), limit: 50 })).items).toHaveLength(0);
      const p1 = await moderation.audit({ limit: 2 });
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await moderation.audit({ limit: 2, cursor: p1.nextCursor! });
      expect(p2.items.map((i) => i.id)).not.toEqual(expect.arrayContaining([p1.items[0]!.id]));
    });
  });
});
