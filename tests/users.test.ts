/** Admin Users: who may be acted on, and the routes' scopes and validation (service mocked). */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';
import { assertMayManage } from '../src/modules/users/service.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';

const ID = '11111111-1111-4111-8111-111111111111';
const admin = (userId: string, isSuper: boolean, scopes: string[]): AuthContext => ({ userId, email: `${userId}@x.com`, role: 'admin', business: null, admin: { isSuper, active: true, scopes } });
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-super': admin('a1', true, []),
  'tok-viewer': admin('a2', false, ['users.view']),
  'tok-disabler': admin('a3', false, ['users.view', 'users.disable']),
  'tok-resetter': admin('a4', false, ['users.view', 'users.reset']),
  'tok-other': admin('a5', false, ['reports.view']),
};
const m = vi.hoisted(() => ({ s: { lookup: vi.fn(), withdrawals: vi.fn(), disable: vi.fn(), enable: vi.fn(), passwordReset: vi.fn() } }));
vi.mock('../src/modules/users/service.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), usersService: m.s }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

describe('who may be managed', () => {
  const target = (over: Partial<{ id: string; role: 'user' | 'seller' | 'admin'; isSuper: boolean }> = {}) => ({ id: 't1', email: 't@x.com', role: 'user' as const, isSuper: false, disabledAt: null, ...over });
  it('lets any admin with the scope act on ordinary accounts', () => {
    expect(() => assertMayManage(admin('a3', false, ['users.disable']), target())).not.toThrow();
    expect(() => assertMayManage(admin('a3', false, ['users.disable']), target({ role: 'seller' }))).not.toThrow();
  });
  it('never on yourself or on a super admin', () => {
    expect(() => assertMayManage(admin('a1', true, []), target({ id: 'a1' }))).toThrow(/own account/);
    expect(() => assertMayManage(admin('a1', true, []), target({ role: 'admin', isSuper: true }))).toThrow(/super admin/);
  });
  it('only a super admin acts on another admin', () => {
    expect(() => assertMayManage(admin('a3', false, ['users.disable']), target({ role: 'admin' }))).toThrow(/Only a super admin/);
    expect(() => assertMayManage(admin('a1', true, []), target({ role: 'admin' }))).not.toThrow();
  });
});

describe('routes', () => {
  let app: FastifyInstance;
  let ip = 0;
  const call = (method: 'GET' | 'POST', url: string, token?: string, payload?: unknown) =>
    app.inject({ method, url, remoteAddress: `10.30.0.${++ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });
  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });

  it('is for admins with the right scope', async () => {
    m.s.lookup.mockResolvedValue({ profile: { id: ID, email: 'a@x.com', fullName: null, phone: null, role: 'user', badge: null, location: null, joinedAt: 'x', emailConfirmedAt: null, lastSignInAt: null, signInMethods: [], ordersPlaced: 0, disabledAt: null, disabledReason: null, admin: null }, referral: { code: null, codeUses: 0, allTime: 0, referredBy: null }, store: null, withdrawals: { items: [], nextCursor: null }, devices: [] });
    m.s.disable.mockResolvedValue({ ok: true, disabledAt: 'x', signInBlocked: true });
    m.s.enable.mockResolvedValue({ ok: true, disabledAt: null, signInBlocked: false });
    m.s.passwordReset.mockResolvedValue({ ok: true });
    const q = '/admin/users?email=a@x.com';
    expect((await call('GET', q)).statusCode).toBe(401);
    expect((await call('GET', q, 'tok-user')).statusCode).toBe(403);
    expect((await call('GET', q, 'tok-other')).statusCode).toBe(403);
    expect((await call('GET', q, 'tok-viewer')).statusCode).toBe(200);
    expect((await call('POST', `/admin/users/${ID}/disable`, 'tok-viewer', { reason: 'abuse' })).statusCode).toBe(403);
    expect((await call('POST', `/admin/users/${ID}/disable`, 'tok-resetter', { reason: 'abuse' })).statusCode).toBe(403);
    expect((await call('POST', `/admin/users/${ID}/disable`, 'tok-disabler', { reason: 'abuse' })).statusCode).toBe(200);
    expect((await call('POST', `/admin/users/${ID}/enable`, 'tok-disabler')).statusCode).toBe(200);
    expect((await call('POST', `/admin/users/${ID}/password-reset`, 'tok-disabler')).statusCode).toBe(403);
    expect((await call('POST', `/admin/users/${ID}/password-reset`, 'tok-resetter')).statusCode).toBe(200);
    expect((await call('POST', `/admin/users/${ID}/password-reset`, 'tok-super')).statusCode).toBe(200);
  });
  it('validates the email, the id and the reason', async () => {
    expect((await call('GET', '/admin/users?email=nope', 'tok-super')).statusCode).toBe(400);
    expect((await call('GET', '/admin/users', 'tok-super')).statusCode).toBe(400);
    expect((await call('GET', '/admin/users/not-a-uuid/withdrawals', 'tok-super')).statusCode).toBe(400);
    expect((await call('POST', `/admin/users/${ID}/disable`, 'tok-super', { reason: 'x' })).statusCode).toBe(400);
    expect((await call('POST', `/admin/users/${ID}/disable`, 'tok-super', {})).statusCode).toBe(400);
  });
});
