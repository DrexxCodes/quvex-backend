/** HTTP tests for Stage 11: the scope hook on /admin, the IAM endpoint, the Teams routes and the referral routes. Services are mocked. */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ALL_SCOPES } from '../src/modules/iam/scopes.js';
import type { AuthContext } from '../src/modules/auth/types.js';
import type { iamService } from '../src/modules/iam/service.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const ID = '11111111-1111-4111-8111-111111111111';
const admin = (userId: string, scopes: string[], over: { isSuper?: boolean; active?: boolean } = {}): AuthContext => ({
  userId, email: `${userId}@x.com`, role: 'admin', business: null, admin: { isSuper: over.isSuper ?? false, active: over.active ?? true, scopes },
});
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-super': admin('s1', [...ALL_SCOPES], { isSuper: true }),
  'tok-viewer': admin('v1', ['approvals.view', 'referrals.view']),
  'tok-decider': admin('d1', ['approvals.view', 'approvals.decide', 'team.view', 'team.manage']),
  'tok-off': admin('o1', ['approvals.view'], { active: false }),
  'tok-bare': { userId: 'b1', email: 'b@x.com', role: 'admin', business: null },
};
const m = vi.hoisted(() => ({
  iam: { me: vi.fn(), list: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn() },
  referrals: { mine: vi.fn(), generate: vi.fn(), check: vi.fn(), claim: vi.fn(), adminList: vi.fn(), adminDetail: vi.fn(), adminSignups: vi.fn() },
  products: { queue: vi.fn() },
}));
vi.mock('../src/modules/iam/service.js', async (orig) => ({ iamService: { ...(await orig<{ iamService: typeof iamService }>()).iamService, list: m.iam.list, add: m.iam.add, update: m.iam.update, remove: m.iam.remove } }));
vi.mock('../src/modules/referrals/service.js', () => ({ referralsService: m.referrals }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.20.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe('the scope hook on /admin', () => {
  it('answers 401 to guests on a sample of admin routes', async () => {
    for (const [method, url] of [['GET', '/admin/summary'], ['GET', '/admin/team'], ['GET', '/admin/referrals'], ['PATCH', '/admin/settings']] as const) {
      expect((await call(method, url)).statusCode, `${method} ${url}`).toBe(401);
    }
  });
  it('answers 403 to buyers, to an admin with no scopes and to a switched-off admin', async () => {
    for (const tok of ['tok-user', 'tok-bare', 'tok-off']) expect((await call('GET', '/admin/approvals/products', tok)).statusCode, tok).toBe(403);
  });
  it('lets a scope reach only its own routes', async () => {
    m.referrals.adminList.mockResolvedValue({ items: [], nextCursor: null });
    expect((await call('GET', '/admin/referrals', 'tok-viewer')).statusCode).toBe(200);
    expect((await call('GET', '/admin/team', 'tok-viewer')).statusCode).toBe(403);
    expect((await call('GET', '/admin/audit', 'tok-viewer')).statusCode).toBe(403);
    expect((await call('POST', `/admin/approvals/products/${ID}/approve`, 'tok-viewer')).statusCode).toBe(403);
    expect((await call('PATCH', '/admin/settings', 'tok-decider', {})).statusCode).toBe(403);
  });
  it('an action scope passes the hook (the route then does its own work)', async () => {
    const res = await call('POST', `/admin/approvals/products/${ID}/reject`, 'tok-decider', { reason: 'no' });
    expect(res.statusCode).not.toBe(403);
    expect(res.statusCode).not.toBe(401);
  });
  it('a super admin passes every scope', async () => {
    m.iam.list.mockResolvedValue({ items: [] });
    expect((await call('GET', '/admin/team', 'tok-super')).statusCode).toBe(200);
  });
});

describe('GET /iam/me', () => {
  it('needs an admin', async () => {
    expect((await call('GET', '/iam/me')).statusCode).toBe(401);
    expect((await call('GET', '/iam/me', 'tok-user')).statusCode).toBe(403);
  });
  it('returns the scopes and the catalogue, also for a switched-off admin', async () => {
    const res = await call('GET', '/iam/me', 'tok-viewer');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.scopes).toEqual(['approvals.view', 'referrals.view']);
    expect(body.isSuper).toBe(false);
    expect(body.catalog.length).toBe(ALL_SCOPES.length);
    const off = (await call('GET', '/iam/me', 'tok-off')).json();
    expect(off.active).toBe(false);
  });
  it('a super admin sees every scope', async () => {
    const body = (await call('GET', '/iam/me', 'tok-super')).json();
    expect(body.isSuper).toBe(true);
    expect(body.scopes).toEqual([...ALL_SCOPES]);
  });
});

describe('Teams routes', () => {
  it('validates before calling the service', async () => {
    expect((await call('POST', '/admin/team', 'tok-super', { email: 'nope' })).statusCode).toBe(400);
    expect((await call('PATCH', `/admin/team/${ID}`, 'tok-super', {})).statusCode).toBe(400);
    expect((await call('PATCH', `/admin/team/${ID}`, 'tok-super', { scopes: [], grant: [] })).statusCode).toBe(400);
    expect((await call('PATCH', '/admin/team/not-a-uuid', 'tok-super', { active: false })).statusCode).toBe(400);
    expect(m.iam.update).not.toHaveBeenCalled();
  });
  it('passes the caller, never an id from the body', async () => {
    m.iam.update.mockResolvedValue({ userId: ID, email: 'a@x.com', fullName: null, isSuper: false, active: false, scopes: [], addedByEmail: null, createdAt: new Date().toISOString() });
    const res = await call('PATCH', `/admin/team/${ID}`, 'tok-decider', { active: false });
    expect(res.statusCode).toBe(200);
    expect(m.iam.update).toHaveBeenCalledWith(expect.objectContaining({ userId: 'd1' }), ID, { active: false });
  });
  it('adds and removes through the service', async () => {
    m.iam.add.mockResolvedValue({ userId: ID, email: 'n@x.com', fullName: null, isSuper: false, active: true, scopes: ['approvals.view'], addedByEmail: 's1@x.com', createdAt: new Date().toISOString() });
    const add = await call('POST', '/admin/team', 'tok-super', { email: 'N@X.com', scopes: ['approvals.view'] });
    expect(add.statusCode).toBe(201);
    expect(m.iam.add).toHaveBeenCalledWith(expect.objectContaining({ userId: 's1' }), { email: 'n@x.com', scopes: ['approvals.view'] });
    m.iam.remove.mockResolvedValue({ ok: true });
    expect((await call('DELETE', `/admin/team/${ID}`, 'tok-super')).statusCode).toBe(200);
  });
});

describe('referral routes', () => {
  it('my referrals need an account', async () => {
    for (const [method, url] of [['GET', '/referrals/me'], ['POST', '/referrals/me/code'], ['POST', '/referrals/claim']] as const) expect((await call(method, url, undefined, method === 'GET' ? undefined : {})).statusCode, url).toBe(401);
  });
  it('generates for the caller only', async () => {
    m.referrals.generate.mockResolvedValue({ code: 'qvx-a93c4d', created: true });
    const res = await call('POST', '/referrals/me/code', 'tok-user');
    expect(res.statusCode).toBe(200);
    expect(m.referrals.generate).toHaveBeenCalledWith('u1');
  });
  it('the public check is open and validates the shape of the query', async () => {
    m.referrals.check.mockResolvedValue({ valid: true });
    expect((await call('GET', '/referrals/check?code=qvx-a93c4d')).json()).toEqual({ valid: true });
    expect((await call('GET', '/referrals/check')).statusCode).toBe(400);
  });
  it('claim rejects a malformed code before the database is asked', async () => {
    expect((await call('POST', '/referrals/claim', 'tok-user', { code: 'hello' })).statusCode).toBe(400);
    m.referrals.claim.mockResolvedValue({ status: 'ok' });
    expect((await call('POST', '/referrals/claim', 'tok-user', { code: 'QVX-A93C4D' })).json()).toEqual({ status: 'ok' });
    expect(m.referrals.claim).toHaveBeenCalledWith('u1', 'qvx-a93c4d');
  });
  it('admin lists page 20 at a time and cap the page size', async () => {
    m.referrals.adminList.mockResolvedValue({ items: [], nextCursor: null });
    await call('GET', '/admin/referrals', 'tok-viewer');
    expect(m.referrals.adminList).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20 }));
    expect((await call('GET', '/admin/referrals?limit=500', 'tok-viewer')).statusCode).toBe(400);
    expect((await call('GET', `/admin/referrals/${ID}/signups`, 'tok-user')).statusCode).toBe(403);
  });
});
