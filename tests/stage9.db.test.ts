/** Database tests for Stage 9: locations, KYC and badges, NDPR purge, roommates, reports, lodge zones and contact. Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { authRepository as AuthRepo } from '../src/modules/auth/repository.js';
import type { locationsService as LocationsSvc } from '../src/modules/locations/service.js';
import type { lodgesService as LodgesSvc } from '../src/modules/lodges/service.js';
import type { roommatesService as RoommatesSvc } from '../src/modules/roommates/service.js';
import type { verificationService as VerificationSvc } from '../src/modules/verification/service.js';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const SB = 'https://proj.supabase.co';
const U = {
  stu: '99999999-0000-4000-8000-000000000001', stu2: '99999999-0000-4000-8000-000000000002', mer: '99999999-0000-4000-8000-000000000003',
  agent: '99999999-0000-4000-8000-000000000004', plain: '99999999-0000-4000-8000-000000000005', admin: '99999999-0000-4000-8000-000000000006',
};

const storage = vi.hoisted(() => ({
  signKycDocs: vi.fn(async (paths: string[]) => paths.map((p) => `https://signed.test/${p}?t=1`)),
  removeKycDocs: vi.fn(async () => undefined),
  removeProductMedia: vi.fn(async () => undefined),
}));
vi.mock('../src/providers/supabase/storage.js', () => storage);

describe.skipIf(!url)('stage 9 database', () => {
  let c: pg.Client;
  let n = 0;
  let loc: { state: string; inst: string; campus: string; ifite: string; tempsite: string; awkaHub: string };
  let businesses: { merchant: string; agent: string };

  // dynamic imports, filled in beforeAll
  let verification: typeof VerificationSvc;
  let roommates: typeof RoommatesSvc;
  let locations: typeof LocationsSvc;
  let lodges: typeof LodgesSvc;
  let auth: typeof AuthRepo;

  const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
  const admin = { id: U.admin, email: 'admin@x.com' };
  const setting = (key: string, value: unknown) => c.query(`insert into public.platform_settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [key, JSON.stringify(value)]);
  const photo = (user: string) => `${user}/${randomUUID()}.jpg`;
  const submitInput = (user: string, kind: 'student' | 'merchant' | 'lodge_agent', over: Record<string, unknown> = {}) => ({
    kind, idType: kind === 'student' ? ('student_id' as const) : ('nin' as const), idPath: photo(user), selfiePath: photo(user), extraPath: null, details: kind === 'student' ? null : 'Shop 4, Ifite Road, Awka', consent: true as const, ...over,
  });
  const verify = async (user: string, kind: 'student' | 'merchant' | 'lodge_agent') => {
    const v = await verification.submit(user, submitInput(user, kind));
    await verification.decide(v.id, true, admin, null);
    return v;
  };
  const media = (user: string, count = 1) => Array.from({ length: count }, () => `${SB}/storage/v1/object/public/product-media/${user}/${randomUUID()}.webp`);
  const post = (user: string, over: Record<string, unknown> = {}) => ({
    zoneId: loc.ifite, apartmentArea: 'Opposite the Ifite junction', moveInDate: inDays(30), houseNotes: 'Quiet street, water and light', ownGender: 'female' as const, preferredGender: 'female' as const,
    rentSplitKobo: 8_000_000, contactPhone: '08012345678', whatsapp: '08012345678', photos: media(user, 2), ...over,
  });
  const lodgeRow = async (zoneId: string | null, status = 'active') => {
    n += 1;
    return (await c.query(
      `insert into public.lodge_listings (business_id, slug, title, description, status, annual_rent_kobo, state, zone, zone_id, published_at, expires_at) values ($1, $2, $3, 'A clean room near campus with water', $4, 20000000, 'Anambra', 'Ifite', $5, now(), now() + interval '30 days') returning id, slug`,
      [businesses.agent, `z-lodge-${n}-${randomUUID().slice(0, 6)}`, `Zone lodge ${n}`, status, zoneId],
    )).rows[0] as { id: string; slug: string };
  };

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await resetDatabase(c);
    for (const [k, id] of Object.entries(U)) await c.query('insert into auth.users (id, email) values ($1, $2)', [id, `${k}@x.com`]);
    await c.query(`update public.profiles set role = 'admin' where id = $1`, [U.admin]);
    await c.query(`update public.profiles set full_name = 'Ada Student' where id = $1`, [U.stu]);
    const l = async (q: string) => (await c.query(q)).rows[0].id as string;
    loc = {
      state: await l(`select id from public.locations where kind = 'state' and name = 'Anambra'`),
      inst: await l(`select id from public.locations where kind = 'institution' and name = 'UNIZIK'`),
      campus: await l(`select id from public.locations where kind = 'campus' and name = 'Awka Campus'`),
      ifite: await l(`select id from public.locations where kind = 'zone' and name = 'Ifite'`),
      tempsite: await l(`select id from public.locations where kind = 'zone' and name = 'Tempsite'`),
      awkaHub: await l(`select id from public.locations where kind = 'hub' and name = 'Awka'`),
    };
    process.env.DATABASE_URL = url;
    process.env.SUPABASE_URL = SB;
    process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
    process.env.APP_URL = 'http://localhost:3000';
    ({ verificationService: verification } = await import('../src/modules/verification/service.js'));
    ({ roommatesService: roommates } = await import('../src/modules/roommates/service.js'));
    ({ locationsService: locations } = await import('../src/modules/locations/service.js'));
    ({ lodgesService: lodges } = await import('../src/modules/lodges/service.js'));
    ({ authRepository: auth } = await import('../src/modules/auth/repository.js'));
    const mk = async (user: string, kind: 'merchant' | 'lodge_agent', name: string) => {
      const r = await auth.createBusiness(user, { storeName: name, username: name.toLowerCase().replace(/\W/g, '_'), kind, contactPhone: '08011111111', whatsapp: '08011111111' });
      if (!r.ok) throw new Error(r.reason);
      return r.business.id;
    };
    businesses = { merchant: await mk(U.mer, 'merchant', 'Merchant Store'), agent: await mk(U.agent, 'lodge_agent', 'Agent Homes') };
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await c.end();
  });

  describe('locations', () => {
    it('is preloaded with the Anambra tree and the six city hubs', async () => {
      const zones = (await c.query(`select name from public.locations where kind = 'zone' order by sort_order`)).rows.map((r) => r.name);
      expect(zones).toEqual(['Ifite', 'Tempsite', 'Aroma', 'Amansea', 'School Hostels']);
      expect((await c.query(`select count(*)::int as n from public.locations where kind = 'hub'`)).rows[0].n).toBe(6);
    });
    it('keeps every row under the right kind of parent, and never moves it', async () => {
      await expect(c.query(`insert into public.locations (kind, parent_id, name) values ('zone', $1, 'Wrong Parent')`, [loc.state])).rejects.toThrow(/cannot sit under/);
      await expect(c.query(`insert into public.locations (kind, name, parent_id) values ('state', 'Has Parent', $1)`, [loc.state])).rejects.toThrow(/locations_parent_chk/);
      await expect(c.query(`update public.locations set parent_id = $1 where id = $2`, [loc.inst, loc.ifite])).rejects.toThrow(/cannot be moved/);
    });
    it('refuses a sibling with the same name in any letter case', async () => {
      await expect(locations.create(admin, { kind: 'zone', parentId: loc.campus, name: 'IFITE' })).rejects.toThrow(/already/);
      const z = await locations.create(admin, { kind: 'zone', parentId: loc.campus, name: 'Express Hostels' });
      expect(z.isActive).toBe(true);
      expect((await c.query(`select count(*)::int as n from public.audit_logs where action = 'location.create'`)).rows[0].n).toBeGreaterThan(0);
    });
    it('rejects a wrong parent kind through the service', async () => {
      await expect(locations.create(admin, { kind: 'zone', parentId: loc.state, name: 'Nope Zone' })).rejects.toThrow(/must sit under a campus/);
      await expect(locations.create(admin, { kind: 'zone', parentId: randomUUID(), name: 'Orphan Zone' })).rejects.toThrow(/not found/i);
    });
    it('hides children of a deactivated parent without touching them', async () => {
      await locations.update(admin, loc.campus, { isActive: false });
      expect((await c.query('select count(*)::int as n from public.active_locations where parent_id = $1', [loc.campus])).rows[0].n).toBe(0);
      expect((await c.query('select is_active from public.locations where id = $1', [loc.ifite])).rows[0].is_active).toBe(true);
      expect(await (await import('../src/modules/locations/repository.js')).locationsRepository.zoneChain(loc.ifite)).toBeNull();
      await locations.update(admin, loc.campus, { isActive: true });
      expect((await (await import('../src/modules/locations/repository.js')).locationsRepository.zoneChain(loc.ifite))?.campus).toBe('Awka Campus');
    });
  });

  describe('verification', () => {
    it('makes a new store wait for KYC, or go live at once when the toggle is off', async () => {
      expect((await c.query('select status from public.businesses where id = $1', [businesses.merchant])).rows[0].status).toBe('pending');
      await setting('kyc_required_sellers', false);
      const settings = await import('../src/modules/settings/service.js');
      expect((await settings.settingsService.getAll()).kycRequiredSellers).toBe(false);
      const r = await auth.createBusiness(U.plain, { storeName: 'Open Store', username: 'open_store', kind: 'merchant', contactPhone: '0801' }, false);
      expect(r.ok && r.business.status).toBe('active');
      await c.query('delete from public.businesses where owner_id = $1', [U.plain]);
      await c.query(`update public.profiles set role = 'user' where id = $1`, [U.plain]);
      await setting('kyc_required_sellers', true);
    });
    it('only lets a person apply for the badge that matches them', async () => {
      await expect(verification.submit(U.plain, submitInput(U.plain, 'merchant'))).rejects.toThrow(/Only the Verified Student/);
      await expect(verification.submit(U.mer, submitInput(U.mer, 'student'))).rejects.toThrow(/badge you can apply for/);
      await expect(verification.submit(U.stu, submitInput(U.stu, 'student', { idType: 'nin' }))).rejects.toThrow(/does not count/);
    });
    it('accepts photos from the person\'s own folder only, each one different', async () => {
      await expect(verification.submit(U.stu, submitInput(U.stu, 'student', { idPath: photo(U.stu2) }))).rejects.toThrow(/uploaded through the app/);
      await expect(verification.submit(U.stu, submitInput(U.stu, 'student', { selfiePath: `${U.stu}/../${U.stu2}/x.jpg` }))).rejects.toThrow(/uploaded through the app/);
      const same = photo(U.stu);
      await expect(verification.submit(U.stu, submitInput(U.stu, 'student', { idPath: same, selfiePath: same }))).rejects.toThrow(/different file/);
    });
    it('asks a merchant for an address or CAC and a lodge agent for office details', async () => {
      await expect(verification.submit(U.mer, submitInput(U.mer, 'merchant', { details: null }))).rejects.toMatchObject({ code: 'DETAILS_REQUIRED' });
      await expect(verification.submit(U.agent, submitInput(U.agent, 'lodge_agent', { details: null, extraPath: photo(U.agent) }))).rejects.toMatchObject({ code: 'DETAILS_REQUIRED' });
    });
    it('allows one pending request at a time, even if two arrive together', async () => {
      const out = await Promise.allSettled([verification.submit(U.stu, submitInput(U.stu, 'student')), verification.submit(U.stu, submitInput(U.stu, 'student'))]);
      expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect((await c.query(`select count(*)::int as n from public.verifications where user_id = $1 and status = 'pending'`, [U.stu])).rows[0].n).toBe(1);
      const pending = (await c.query(`select id from public.verifications where user_id = $1`, [U.stu])).rows[0].id as string;
      await verification.decide(pending, false, admin, 'The ID photo is blurry');
    });
    it('shows a rejection reason, and lets the person resubmit', async () => {
      const me = await verification.me(U.stu);
      expect(me.latest?.status).toBe('rejected');
      expect(me.latest?.rejectionReason).toBe('The ID photo is blurry');
      expect(me.canApply).toBe(true);
      await expect(verification.decide(randomUUID(), false, admin, 'no such thing here')).rejects.toThrow(/not found/i);
    });
    it('needs a real reason to reject', async () => {
      const v = await verification.submit(U.stu, submitInput(U.stu, 'student'));
      await expect(verification.decide(v.id, false, admin, 'no')).rejects.toThrow(/reason_required/);
      expect((await verification.review(v.id)).status).toBe('pending');
      await verification.decide(v.id, true, admin, null);
    });
    it('approval puts the badge on the person and decides only once', async () => {
      expect((await verification.me(U.stu)).badge).toBe('student');
      expect((await c.query('select badge from public.profiles where id = $1', [U.stu])).rows[0].badge).toBe('student');
      const v = (await c.query(`select id from public.verifications where user_id = $1 and status = 'approved'`, [U.stu])).rows[0].id as string;
      await expect(verification.decide(v, true, admin, null)).rejects.toThrow(/already decided/);
      expect((await verification.me(U.stu)).canApply).toBe(false);
      await expect(verification.submit(U.stu, submitInput(U.stu, 'student'))).rejects.toThrow(/already verified/);
    });
    it('approving a seller badges the store and switches a waiting store to active', async () => {
      const v = await verification.submit(U.mer, submitInput(U.mer, 'merchant'));
      const results = await Promise.allSettled([verification.decide(v.id, true, admin, null), verification.decide(v.id, true, admin, null)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const b = (await c.query('select status, badge from public.businesses where id = $1', [businesses.merchant])).rows[0];
      expect(b).toEqual({ status: 'active', badge: 'merchant' });
      expect((await c.query('select badge from public.profiles where id = $1', [U.mer])).rows[0].badge).toBe('merchant');
    });
    it('does not switch a suspended or banned store back on', async () => {
      await c.query(`update public.businesses set status = 'suspended' where id = $1`, [businesses.agent]);
      await verify(U.agent, 'lodge_agent');
      expect((await c.query('select status, badge from public.businesses where id = $1', [businesses.agent])).rows[0]).toEqual({ status: 'suspended', badge: 'lodge_agent' });
      await c.query(`update public.businesses set status = 'active' where id = $1`, [businesses.agent]);
    });
    it('lets a verified student open a student store without a second review', async () => {
      const r = await auth.createBusiness(U.stu, { storeName: 'Ada Thrift', username: 'ada_thrift', kind: 'student', contactPhone: '0801' });
      expect(r.ok && r.business.status).toBe('active');
      expect((await c.query('select badge from public.businesses where owner_id = $1', [U.stu])).rows[0].badge).toBe('student');
    });
    it('shows the badge in the public seller data', async () => {
      const { sellersRepository } = await import('../src/modules/sellers/repository.js');
      expect((await sellersRepository.getPublic('merchant_store'))?.badge).toBe('merchant');
    });
    it('never lets a signed-in client write its own badge', async () => {
      await c.query('grant update on public.profiles to authenticated');
      await c.query('begin');
      try {
        await c.query('set local role authenticated');
        await c.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`, [U.plain]);
        await expect(c.query(`update public.profiles set badge = 'student' where id = $1`, [U.plain])).rejects.toThrow(/badges can only be changed by the backend/);
      } finally {
        await c.query('rollback');
      }
    });
    it('hands the admin signed links, and none once the photos are gone', async () => {
      const v = await verification.submit(U.plain, submitInput(U.plain, 'student'));
      const r = await verification.review(v.id);
      expect(r.idUrl).toContain('signed.test');
      expect(r.selfieUrl).toContain('signed.test');
      expect(r.business).toBeNull();
      await verification.decide(v.id, true, admin, null);
    });
    it('deletes decided photos in one click and keeps the decision, but never a pending request\'s', async () => {
      const done = (await c.query(`select id from public.verifications where user_id = $1 and status = 'approved'`, [U.plain])).rows[0].id as string;
      const next = await verification.submit(U.stu2, submitInput(U.stu2, 'student'));
      storage.removeKycDocs.mockClear();
      await expect(verification.adminDeleteDocs(next.id)).rejects.toThrow(/once a request is decided/);
      expect((await verification.deleteMyDocs(U.stu2)).deleted).toBe(0);
      expect(storage.removeKycDocs).not.toHaveBeenCalled();
      expect((await verification.deleteMyDocs(U.plain)).deleted).toBe(1);
      const row = (await c.query('select id_path, selfie_path, docs_deleted_at, status from public.verifications where id = $1', [done])).rows[0];
      expect(row.id_path).toBeNull();
      expect(row.docs_deleted_at).not.toBeNull();
      expect(row.status).toBe('approved');
      expect((await verification.review(done)).idUrl).toBeNull();
      expect((await verification.deleteMyDocs(U.plain)).deleted).toBe(0);
      await verification.decide(next.id, true, admin, null);
    });
    it('purges photos after the set number of days and leaves newer ones', async () => {
      await setting('kyc_purge_days', 30);
      const old = (await c.query(`select id from public.verifications where user_id = $1 and status = 'approved'`, [U.stu2])).rows[0].id as string;
      expect((await c.query('select purge_at > now() + interval \'29 days\' as ok from public.verifications where id = $1', [old])).rows[0].ok).toBe(true);
      expect(await verification.purgeDue()).toBe(0);
      await c.query(`update public.verifications set purge_at = now() - interval '1 minute' where id = $1`, [old]);
      storage.removeKycDocs.mockClear();
      expect(await verification.purgeDue()).toBe(1);
      expect(storage.removeKycDocs).toHaveBeenCalledTimes(1);
      expect(await verification.purgeDue()).toBe(0);
    });
    it('keeps the photos if storage fails, and tries again next time', async () => {
      const id = (await c.query(`select id from public.verifications where user_id = $1 and docs_deleted_at is null and decided_at is not null limit 1`, [U.stu])).rows[0]?.id as string;
      expect(id).toBeTruthy();
      await c.query(`update public.verifications set purge_at = now() - interval '1 minute' where id = $1`, [id]);
      storage.removeKycDocs.mockRejectedValueOnce(new Error('storage down'));
      expect(await verification.purgeDue(50, { warn: () => undefined })).toBe(0);
      expect((await c.query('select docs_deleted_at from public.verifications where id = $1', [id])).rows[0].docs_deleted_at).toBeNull();
      expect(await verification.purgeDue()).toBe(1);
    });
    it('lets only a Verified Student switch to Alumni, to a hub, a state or a campus', async () => {
      await expect(verification.upgradeAlumni(U.mer, loc.awkaHub)).rejects.toThrow(/Only a Verified Student/);
      await expect(verification.upgradeAlumni(U.stu2, loc.ifite)).rejects.toThrow(/city hub, a state or a campus/);
      const me = await verification.upgradeAlumni(U.stu2, loc.awkaHub);
      expect(me.badge).toBe('alumni');
      expect(me.locationId).toBe(loc.awkaHub);
      expect(me.canApply).toBe(false);
      await expect(verification.upgradeAlumni(U.stu2, loc.awkaHub)).rejects.toThrow(/Only a Verified Student/);
    });
  });

  describe('roommates', () => {
    it('is only for a Verified Student', async () => {
      await expect(roommates.create(U.mer, post(U.mer))).rejects.toThrow(/Verified Student/);
    });
    it('checks the zone, the date and where the photos came from', async () => {
      await expect(roommates.create(U.stu, post(U.stu, { zoneId: loc.campus }))).rejects.toThrow(/lodge zone/);
      await expect(roommates.create(U.stu, post(U.stu, { moveInDate: '2020-01-01' }))).rejects.toThrow(/past/);
      await expect(roommates.create(U.stu, post(U.stu, { photos: media(U.stu2, 1) }))).rejects.toThrow(/uploaded through Quvex/);
    });
    it('goes live at once with an expiry date and a reference', async () => {
      await setting('roommate_expiry_days', 14);
      const p = await roommates.create(U.stu, post(U.stu));
      expect(p.status).toBe('active');
      expect(p.ref).toMatch(/^RM-[A-Z2-9]{6}$/);
      expect(p.coverUrl).toBe(p.photos[0]);
      const days = (new Date(p.expiresAt!).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(13.9);
      expect(days).toBeLessThan(14.1);
    });
    it('caps live posts per student', async () => {
      await roommates.create(U.stu, post(U.stu));
      await roommates.create(U.stu, post(U.stu));
      await expect(roommates.create(U.stu, post(U.stu))).rejects.toThrow(/3 live posts/);
    });
    it('keeps numbers out of the public post and the feed', async () => {
      const feed = await roommates.browse({ limit: 50 });
      expect(JSON.stringify(feed)).not.toContain('08012345678');
      const ref = feed.items[0]!.ref;
      const one = await roommates.byRef(ref, null);
      expect(JSON.stringify(one)).not.toContain('08012345678');
      expect(one.author.name).toBe('Ada');
      expect(one.author.badge).toBe('student');
      expect(one.author.avatarSeed).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(one)).not.toContain('@x.com');
    });
    it('filters the feed by zone, campus, gender, budget and move-in date', async () => {
      await roommates.listMine(U.stu).then(async ({ items }) => { for (const p of items) await roommates.act(U.stu, p.id, 'remove'); });
      await roommates.create(U.stu, post(U.stu, { zoneId: loc.ifite, ownGender: 'female', preferredGender: 'female', rentSplitKobo: 5_000_000, moveInDate: inDays(40) }));
      await roommates.create(U.stu, post(U.stu, { zoneId: loc.tempsite, ownGender: 'male', preferredGender: 'any', rentSplitKobo: 12_000_000, moveInDate: inDays(200) }));
      expect((await roommates.browse({ limit: 50, zoneId: loc.tempsite })).items).toHaveLength(1);
      expect((await roommates.browse({ limit: 50, campusId: loc.campus })).items).toHaveLength(2);
      expect((await roommates.browse({ limit: 50, gender: 'male' })).items.every((i) => i.ownGender === 'male')).toBe(true);
      expect((await roommates.browse({ limit: 50, minBudget: 6_000_000 })).items).toHaveLength(1);
      expect((await roommates.browse({ limit: 50, maxBudget: 6_000_000 })).items).toHaveLength(1);
      expect((await roommates.browse({ limit: 50, moveInFrom: inDays(100) })).items).toHaveLength(1);
      expect((await roommates.browse({ limit: 50, moveInTo: inDays(100) })).items).toHaveLength(1);
    });
    it('matches same-gender by default: a woman sees women, a man sees men who would share with him', async () => {
      const women = await roommates.browse({ limit: 50, lookingAs: 'female' });
      expect(women.items.every((i) => i.ownGender === 'female' && ['female', 'any'].includes(i.preferredGender))).toBe(true);
      expect(women.items).toHaveLength(1);
      const men = await roommates.browse({ limit: 50, lookingAs: 'male' });
      expect(men.items.every((i) => i.ownGender === 'male')).toBe(true);
      expect(men.items).toHaveLength(1);
    });
    it('pages without repeats', async () => {
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await roommates.browse({ limit: 1, ...(cursor ? { cursor } : {}) });
        for (const i of page.items) { expect(seen.has(i.id)).toBe(false); seen.add(i.id); }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen.size).toBe(2);
    });
    it('hides posts whose zone is switched off', async () => {
      await locations.update(admin, loc.tempsite, { isActive: false });
      expect((await roommates.browse({ limit: 50 })).items).toHaveLength(1);
      await locations.update(admin, loc.tempsite, { isActive: true });
    });
    it('gives contact details only to a signed-in student, never to the author, and logs it', async () => {
      const ref = (await roommates.browse({ limit: 1 })).items[0]!.ref;
      const out = await roommates.contact(U.plain, ref);
      expect(out.phone).toBe('08012345678');
      expect(out.message).toContain(`Ref #${ref}`);
      await expect(roommates.contact(U.stu, ref)).rejects.toThrow(/your own post/);
      await expect(roommates.contact(U.plain, 'RM-ZZZZZZ')).rejects.toThrow(/not open/);
      expect((await c.query(`select count(*)::int as n from public.contact_logs where kind = 'roommate' and user_id = $1`, [U.plain])).rows[0].n).toBe(1);
    });
    it('can be marked filled, which closes contact but keeps the link readable', async () => {
      const mine = (await roommates.listMine(U.stu)).items[0]!;
      const filled = await roommates.act(U.stu, mine.id, 'fill');
      expect(filled.status).toBe('filled');
      await expect(roommates.contact(U.plain, mine.ref)).rejects.toThrow(/not open/);
      expect((await roommates.byRef(mine.ref, null)).status).toBe('filled');
      await expect(roommates.act(U.stu, mine.id, 'renew')).rejects.toThrow(/cannot renew/);
      await expect(roommates.act(U.stu2, mine.id, 'remove')).rejects.toThrow(/not found/i);
    });
    it('expires old posts and renews them for free', async () => {
      const mine = (await roommates.listMine(U.stu)).items.find((p) => p.status === 'active')!;
      await c.query(`update public.roommate_posts set expires_at = now() - interval '1 minute' where id = $1`, [mine.id]);
      expect(await roommates.expire()).toBe(1);
      expect((await roommates.byRef(mine.ref, null)).status).toBe('expired');
      expect((await roommates.browse({ limit: 50 })).items.some((i) => i.id === mine.id)).toBe(false);
      const renewed = await roommates.act(U.stu, mine.id, 'renew');
      expect(renewed.status).toBe('active');
      expect(new Date(renewed.expiresAt!).getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    });
    it('waits for an admin when approvals are on, then goes live', async () => {
      await setting('approval_required_roommates', true);
      const p = await roommates.create(U.stu, post(U.stu, { apartmentArea: 'Behind the market, Amansea' }));
      expect(p.status).toBe('pending_review');
      await expect(roommates.byRef(p.ref, null)).rejects.toThrow(/not found/i);
      expect((await roommates.byRef(p.ref, U.stu)).status).toBe('pending_review');
      expect((await roommates.queue('pending_review', 20, undefined)).pending).toBe(1);
      await roommates.decide(p.id, { kind: 'approve' }, admin);
      expect((await roommates.byRef(p.ref, null)).status).toBe('active');
      await expect(roommates.decide(p.id, { kind: 'approve' }, admin)).rejects.toThrow(/no longer waiting/);
      await setting('approval_required_roommates', false);
    });
    it('sends a rejected post back with the reason, and an edit puts it back in the queue', async () => {
      await setting('approval_required_roommates', true);
      const p = await roommates.create(U.stu2, post(U.stu2)).catch(() => null);
      expect(p).toBeNull(); // stu2 is Alumni now, not a Verified Student
      await c.query(`update public.profiles set badge = 'student' where id = $1`, [U.stu2]);
      const q = await roommates.create(U.stu2, post(U.stu2));
      await roommates.decide(q.id, { kind: 'reject', reason: 'The photos do not show the room' }, admin);
      expect((await roommates.getMine(U.stu2, q.id)).rejectionReason).toBe('The photos do not show the room');
      const edited = await roommates.update(U.stu2, q.id, post(U.stu2, { houseNotes: 'Added the bedroom photos' }));
      expect(edited.status).toBe('pending_review');
      expect(edited.rejectionReason).toBeNull();
      await roommates.decide(q.id, { kind: 'approve' }, admin);
      await setting('approval_required_roommates', false);
    });
    it('cannot edit a closed post', async () => {
      const filled = (await roommates.listMine(U.stu)).items.find((p) => p.status === 'filled')!;
      await expect(roommates.update(U.stu, filled.id, post(U.stu))).rejects.toThrow(/closed/);
    });
  });

  describe('reports', () => {
    it('takes one report per person per thing and rejects things that do not exist', async () => {
      const target = (await roommates.browse({ limit: 1 })).items[0]!.id;
      await roommates.report(U.plain, { targetType: 'roommate_post', targetId: target, reason: 'scam', details: null });
      await expect(roommates.report(U.plain, { targetType: 'roommate_post', targetId: target, reason: 'scam', details: null })).rejects.toThrow(/already reported/);
      await expect(roommates.report(U.plain, { targetType: 'roommate_post', targetId: randomUUID(), reason: 'scam', details: null })).rejects.toThrow(/Nothing to report/);
      await roommates.report(U.plain, { targetType: 'seller', targetId: businesses.merchant, reason: 'fake', details: 'Photos are copied' });
    });
    it('shows the report count in the review queue', async () => {
      await c.query(`update public.roommate_posts set status = 'pending_review' where id = (select target_id from public.reports where target_type = 'roommate_post' limit 1)`);
      const q = await roommates.queue('pending_review', 20, undefined);
      expect(q.items.some((i) => i.reports === 1)).toBe(true);
      await c.query(`update public.roommate_posts set status = 'active' where status = 'pending_review'`);
    });
  });

  describe('lodge zones and contact', () => {
    const seller = () => ({ userId: U.agent, businessId: businesses.agent });
    const lodgeBody = (over: Record<string, unknown> = {}) => ({
      title: 'Zone tested lodge', description: 'x'.repeat(40), roomType: null, annualRentKobo: 20_000_000, cautionFeeKobo: 0, agencyFeeKobo: 0, state: null, institution: null, campus: null, zone: null, address: null, amenities: [], media: [], zoneId: null, ...over,
    });
    it('fills the place names from the chosen zone', async () => {
      const l = await lodges.create(seller(), lodgeBody({ zoneId: loc.ifite, state: 'Typed Wrongly', zone: 'Typed Zone' }) as never);
      expect([l.state, l.institution, l.campus, l.zone, l.zoneId]).toEqual(['Anambra', 'UNIZIK', 'Awka Campus', 'Ifite', loc.ifite]);
    });
    it('refuses a zone that is missing or switched off', async () => {
      await expect(lodges.create(seller(), lodgeBody({ zoneId: randomUUID() }) as never)).rejects.toThrow(/lodge zone/);
      await locations.update(admin, loc.tempsite, { isActive: false });
      await expect(lodges.create(seller(), lodgeBody({ zoneId: loc.tempsite }) as never)).rejects.toThrow(/lodge zone/);
      await locations.update(admin, loc.tempsite, { isActive: true });
    });
    it('filters the lodge browse by zone and by campus', async () => {
      const a = await lodgeRow(loc.ifite);
      const b = await lodgeRow(loc.tempsite);
      await lodgeRow(null);
      const byZone = await lodges.browse({ sort: 'new', limit: 50, zoneId: loc.tempsite });
      expect(byZone.items.map((i) => i.id)).toEqual([b.id]);
      const byCampus = await lodges.browse({ sort: 'new', limit: 50, campusId: loc.campus });
      expect(byCampus.items.map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
    });
    it('shows the agent badge on the lodge card and page', async () => {
      const l = await lodgeRow(loc.ifite);
      expect((await lodges.detail(l.slug, null)).agentInfo.badge).toBe('lodge_agent');
      expect((await lodges.browse({ sort: 'new', limit: 50, zoneId: loc.ifite })).items[0]!.agent.badge).toBe('lodge_agent');
    });
    it('gives the agent\'s number after the agreement, logged, never for your own or a closed lodge', async () => {
      const l = await lodgeRow(loc.ifite);
      const out = await lodges.contact(U.plain, l.id);
      expect(out.phone).toBe('08011111111');
      expect(out.message).toContain('Zone lodge');
      const log = (await c.query(`select agreed_at from public.contact_logs where kind = 'lodge' and target_id = $1`, [l.id])).rows[0];
      expect(log.agreed_at).not.toBeNull();
      await expect(lodges.contact(U.agent, l.id)).rejects.toThrow(/your own lodge/);
      const closed = await lodgeRow(loc.ifite, 'rented');
      await expect(lodges.contact(U.plain, closed.id)).rejects.toThrow(/not open/);
    });
  });
});
