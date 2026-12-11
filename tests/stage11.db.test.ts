/** Database tests for Stage 11: teams and scopes (loading, rules, cascade) and referrals (attach, count once, claim, daily totals, paging). Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { authRepository as AuthRepo } from '../src/modules/auth/repository.js';
import type { iamService as IamSvc } from '../src/modules/iam/service.js';
import type { referralsService as RefSvc } from '../src/modules/referrals/service.js';
import type { AuthContext } from '../src/modules/auth/types.js';
import { lagosDay } from '../src/lib/lagos.js';
import { ALL_SCOPES } from '../src/modules/iam/scopes.js';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('stage 11 database', () => {
  let c: pg.Client;
  let auth: typeof AuthRepo;
  let iam: typeof IamSvc;
  let referrals: typeof RefSvc;
  let n = 0;

  const user = async (opts: { ref?: string; confirmed?: boolean; name?: string } = {}) => {
    n += 1;
    const id = randomUUID();
    await c.query('insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values ($1, $2, $3, $4::jsonb)', [
      id, `u${n}-${id.slice(0, 4)}@x.com`, opts.confirmed === false ? null : new Date(), JSON.stringify({ full_name: opts.name ?? `User ${n}`, ...(opts.ref ? { ref: opts.ref } : {}) }),
    ]);
    return id;
  };
  const emailOf = async (id: string) => (await c.query('select email::text as e from public.profiles where id = $1', [id])).rows[0].e as string;
  const ctx = async (id: string): Promise<AuthContext> => (await auth.loadContext(id))!;
  const superAdmin = async () => {
    const id = await user();
    await c.query(`update public.profiles set role = 'admin' where id = $1`, [id]);
    await c.query('update public.admin_members set is_super = true where user_id = $1', [id]);
    return ctx(id);
  };
  const teammate = async (by: AuthContext, scopes: string[]) => {
    const id = await user();
    await iam.add(by, { email: await emailOf(id), scopes });
    return id;
  };
  const stats = async (id: string) => ({
    total: (await c.query('select total_referrals from public.referral_stats where user_id = $1', [id])).rows[0]?.total_referrals ?? 0,
    today: (await c.query('select signups from public.referral_daily where referrer_id = $1 and day = $2::date', [id, lagosDay()])).rows[0]?.signups ?? 0,
    uses: (await c.query('select uses from public.referral_codes where user_id = $1', [id])).rows[0]?.uses ?? 0,
  });

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await resetDatabase(c);
    process.env.DATABASE_URL = url;
    process.env.SUPABASE_URL = 'https://proj.supabase.co';
    process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
    process.env.APP_URL = 'http://localhost:3000';
    ({ authRepository: auth } = await import('../src/modules/auth/repository.js'));
    ({ iamService: iam } = await import('../src/modules/iam/service.js'));
    ({ referralsService: referrals } = await import('../src/modules/referrals/service.js'));
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await c.end();
  });

  describe('teams and scopes', () => {
    it('a role change to admin creates a member row, and back removes it with its scopes', async () => {
      const id = await user();
      await c.query(`update public.profiles set role = 'admin' where id = $1`, [id]);
      expect((await c.query('select is_super, active from public.admin_members where user_id = $1', [id])).rows[0]).toEqual({ is_super: false, active: true });
      await c.query(`insert into public.admin_scopes (user_id, scope) values ($1, 'audit.view')`, [id]);
      await c.query(`update public.profiles set role = 'user' where id = $1`, [id]);
      expect((await c.query('select 1 from public.admin_members where user_id = $1', [id])).rowCount).toBe(0);
      expect((await c.query('select 1 from public.admin_scopes where user_id = $1', [id])).rowCount).toBe(0);
    });

    it('loads scopes with the role: super gets all, a teammate gets theirs, a switched-off admin gets none', async () => {
      const sup = await superAdmin();
      expect(sup.admin).toEqual({ isSuper: true, active: true, scopes: [...ALL_SCOPES] });
      const t = await teammate(sup, ['approvals.decide', 'audit.view']);
      expect((await ctx(t)).admin).toEqual({ isSuper: false, active: true, scopes: ['approvals.decide', 'approvals.view', 'audit.view'] });
      await iam.update(sup, t, { active: false });
      expect((await ctx(t)).admin).toEqual({ isSuper: false, active: false, scopes: [] });
      expect((await auth.loadContext(await user()))!.admin).toBeUndefined();
    });

    it('only a super admin adds admins, and only plain buyer accounts can join', async () => {
      const sup = await superAdmin();
      const t = await teammate(sup, ['team.view', 'team.manage']);
      const other = await user();
      await expect(iam.add(await ctx(t), { email: await emailOf(other), scopes: [] })).rejects.toMatchObject({ statusCode: 403 });
      await expect(iam.add(sup, { email: 'nobody@x.com', scopes: [] })).rejects.toMatchObject({ statusCode: 404 });
      await expect(iam.add(sup, { email: await emailOf(t), scopes: [] })).rejects.toMatchObject({ statusCode: 409 });
      const seller = await user();
      await c.query(`insert into public.businesses (owner_id, store_name, username, kind, contact_phone) values ($1, 'Seller Store', $2, 'merchant', '08011111111')`, [seller, `s_${n}_${seller.slice(0, 4)}`]);
      await c.query(`update public.profiles set role = 'seller' where id = $1`, [seller]);
      await expect(iam.add(sup, { email: await emailOf(seller), scopes: [] })).rejects.toMatchObject({ statusCode: 409 });
      await expect(iam.add(sup, { email: await emailOf(other), scopes: ['made.up'] })).rejects.toMatchObject({ statusCode: 400 });
      expect((await c.query('select role from public.profiles where id = $1', [other])).rows[0].role).toBe('user');
    });

    it('a teammate can only hand out scopes they hold, never touch themselves or a super admin', async () => {
      const sup = await superAdmin();
      const bossId = await teammate(sup, ['team.view', 'team.manage', 'approvals.view', 'approvals.decide']);
      const boss = await ctx(bossId);
      const worker = await teammate(sup, ['approvals.view']);

      await iam.update(boss, worker, { grant: ['approvals.decide'] });
      expect((await ctx(worker)).admin!.scopes).toEqual(['approvals.decide', 'approvals.view']);
      await expect(iam.update(boss, worker, { grant: ['money.view'] })).rejects.toMatchObject({ statusCode: 403 });
      await expect(iam.update(boss, bossId, { revoke: ['approvals.decide'] })).rejects.toMatchObject({ statusCode: 403 });
      await expect(iam.update(boss, sup.userId, { active: false })).rejects.toMatchObject({ statusCode: 403 });
      await expect(iam.update(sup, sup.userId, { active: false })).rejects.toMatchObject({ statusCode: 403 });
      expect((await ctx(worker)).admin!.scopes).not.toContain('money.view');
    });

    it('revoking View takes the actions with it; replacing the whole set works; the super admin can edit anyone below', async () => {
      const sup = await superAdmin();
      const t = await teammate(sup, ['approvals.decide', 'audit.view']);
      await iam.update(sup, t, { revoke: ['approvals.view'] });
      expect((await ctx(t)).admin!.scopes).toEqual(['audit.view']);
      await iam.update(sup, t, { scopes: ['money.decide'] });
      expect((await ctx(t)).admin!.scopes).toEqual(['money.decide', 'money.view']);
      await expect(iam.update(sup, t, { grant: ['bogus.scope'] })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('remove makes them a buyer again, and every change is in the audit log', async () => {
      const sup = await superAdmin();
      const t = await teammate(sup, ['audit.view']);
      await iam.update(sup, t, { grant: ['money.view'], active: false });
      await expect(iam.remove(await ctx(t), sup.userId)).rejects.toMatchObject({ statusCode: 403 });
      await iam.remove(sup, t);
      expect((await c.query('select role from public.profiles where id = $1', [t])).rows[0].role).toBe('user');
      const actions = (await c.query(`select action, details from public.audit_logs where entity_id = $1 order by created_at`, [t])).rows;
      expect(actions.map((a) => a.action)).toEqual(['team.add', 'team.update', 'team.remove']);
      expect(actions[1].details).toEqual({ added: ['money.view'], active: false });
    });

    it('signed-in clients cannot write the member or scope tables', async () => {
      const id = await user();
      await c.query('begin');
      await c.query('set local role authenticated');
      await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [id]);
      await expect(c.query(`insert into public.admin_scopes (user_id, scope) values ($1, 'audit.view')`, [id])).rejects.toThrow();
      await c.query('rollback');
    });
  });

  describe('referrals', () => {
    it('hands out one code per person, in the qvx-xxxxxx shape, and keeps it', async () => {
      const a = await user();
      const first = await referrals.generate(a);
      expect(first.created).toBe(true);
      expect(first.code).toMatch(/^qvx-[a-z0-9]{6}$/);
      expect(await referrals.generate(a)).toEqual({ code: first.code, created: false });
      expect((await referrals.mine(a)).code).toBe(first.code);
      expect(await referrals.check(first.code.toUpperCase())).toEqual({ valid: true });
      expect(await referrals.check('qvx-zzzzzz')).toEqual({ valid: false });
      expect(await referrals.check('hello')).toEqual({ valid: false });
    });

    it('a signup with a code is counted when the email is confirmed, once', async () => {
      const owner = await user();
      const { code } = await referrals.generate(owner);
      const guest = await user({ ref: code, confirmed: false });
      expect((await c.query('select counted_at from public.referrals where referred_id = $1', [guest])).rows[0].counted_at).toBeNull();
      expect(await stats(owner)).toEqual({ total: 0, today: 0, uses: 0 });

      await c.query('update auth.users set email_confirmed_at = now() where id = $1', [guest]);
      expect(await stats(owner)).toEqual({ total: 1, today: 1, uses: 1 });
      await c.query('update auth.users set email_confirmed_at = now() where id = $1', [guest]); // again: no double count
      await c.query(`select public.referral_count($1)`, [guest]);
      expect(await stats(owner)).toEqual({ total: 1, today: 1, uses: 1 });
    });

    it('an already confirmed signup (Google, or confirmations off) counts straight away, in upper or lower case', async () => {
      const owner = await user();
      const { code } = await referrals.generate(owner);
      await user({ ref: code.toUpperCase() });
      await user({ ref: code });
      expect(await stats(owner)).toEqual({ total: 2, today: 2, uses: 2 });
    });

    it('a wrong code never blocks the signup and counts for nobody', async () => {
      const id = await user({ ref: 'qvx-nope00' });
      expect((await c.query('select 1 from public.profiles where id = $1', [id])).rowCount).toBe(1);
      expect((await c.query('select 1 from public.referrals where referred_id = $1', [id])).rowCount).toBe(0);
    });

    it('claim: works once for a new account, refuses own code, old accounts and bad codes', async () => {
      const owner = await user();
      const { code } = await referrals.generate(owner);
      const g = await user();
      expect(await referrals.claim(g, code)).toEqual({ status: 'ok' });
      expect(await referrals.claim(g, code)).toEqual({ status: 'already' });
      expect(await stats(owner)).toEqual({ total: 1, today: 1, uses: 1 });
      expect(await referrals.claim(owner, code)).toEqual({ status: 'self' });
      expect(await referrals.claim(await user(), 'qvx-nope00')).toEqual({ status: 'invalid' });
      const old = await user();
      await c.query(`update public.profiles set created_at = now() - interval '2 days' where id = $1`, [old]);
      expect(await referrals.claim(old, code)).toEqual({ status: 'too_late' });
      expect(await stats(owner)).toEqual({ total: 1, today: 1, uses: 1 });
    });

    it('claim before the email is confirmed waits, then counts on confirmation', async () => {
      const owner = await user();
      const { code } = await referrals.generate(owner);
      const g = await user({ confirmed: false });
      expect(await referrals.claim(g, code)).toEqual({ status: 'ok' });
      expect((await stats(owner)).total).toBe(0);
      await c.query('update auth.users set email_confirmed_at = now() where id = $1', [g]);
      expect((await stats(owner)).total).toBe(1);
    });

    it('the all-time total survives a referred account being deleted; the last 7 days are zero filled', async () => {
      const owner = await user();
      const { code } = await referrals.generate(owner);
      const g = await user({ ref: code });
      await user({ ref: code });
      await c.query(`insert into public.referral_daily (referrer_id, day, signups) values ($1, $2::date, 4)`, [owner, new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10)]);
      await c.query('delete from auth.users where id = $1', [g]);
      const mine = await referrals.mine(owner);
      expect(mine.total).toBe(2);
      expect(mine.last7).toHaveLength(7);
      expect(mine.last7.at(-1)).toEqual({ day: lagosDay(), signups: 2 });
      expect(mine.last7.reduce((s, d) => s + d.signups, 0)).toBeGreaterThanOrEqual(6);
    });

    it('admin lists codes newest first 20 at a time, then the people behind one code 20 at a time', async () => {
      await c.query('truncate public.referral_codes cascade');
      const owners: string[] = [];
      for (let i = 0; i < 25; i++) {
        const o = await user();
        owners.push(o);
        await referrals.generate(o);
        await c.query(`update public.referral_codes set created_at = now() - ($2::int * interval '1 minute') where user_id = $1`, [o, 25 - i]);
      }
      const page1 = await referrals.adminList({ limit: 20 });
      expect(page1.items).toHaveLength(20);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.items[0]!.owner.id).toBe(owners[24]);
      const page2 = await referrals.adminList({ limit: 20, cursor: page1.nextCursor! });
      expect(page2.items).toHaveLength(5);
      expect(page2.nextCursor).toBeNull();
      expect(new Set([...page1.items, ...page2.items].map((i) => i.id)).size).toBe(25);

      const star = page1.items[0]!;
      const { code } = star;
      for (let i = 0; i < 23; i++) await user({ ref: code, confirmed: i % 5 !== 0 });
      const detail = await referrals.adminDetail(star.id);
      expect(detail.uses).toBe(star.uses + 18);
      expect(detail.allTime).toBe(detail.uses);
      expect(detail.last7.at(-1)!.signups).toBe(18);
      const s1 = await referrals.adminSignups(star.id, { limit: 20 });
      expect(s1.items).toHaveLength(20);
      const s2 = await referrals.adminSignups(star.id, { limit: 20, cursor: s1.nextCursor! });
      expect(s2.items).toHaveLength(3);
      expect(s2.nextCursor).toBeNull();
      expect([...s1.items, ...s2.items].filter((i) => i.status === 'pending')).toHaveLength(5);
      await expect(referrals.adminDetail(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
