import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';
import { sessionIdOf } from '../src/lib/jwt-claims.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DEVICE = 'a'.repeat(64);
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null, sessionId: SESSION },
  'tok-nosession': { userId: 'u2', email: 'n@x.com', role: 'user', business: null, sessionId: null },
};

const m = vi.hoisted(() => ({
  repo: { sessions: vi.fn(), revoke: vi.fn(), revokeOthers: vi.fn() },
  store: { listOf: vi.fn(), removeBySession: vi.fn(), removeAllExcept: vi.fn(), revoke: vi.fn() },
  audit: { record: vi.fn() },
}));
vi.mock('../src/modules/devices/repository.js', () => ({ devicesRepository: m.repo }));
vi.mock('../src/modules/notifications/devices.js', async (orig) => ({ ...(await orig<object>()), deviceStore: m.store }));
vi.mock('../src/modules/audit/repository.js', () => ({ auditRepository: m.audit }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.9.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });
beforeEach(() => { for (const g of Object.values(m)) for (const f of Object.values(g)) (f as ReturnType<typeof vi.fn>).mockReset(); });

describe('sessionIdOf', () => {
  const token = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  it('reads the session id', () => expect(sessionIdOf(token({ session_id: SESSION }))).toBe(SESSION));
  it('is null when missing or malformed', () => {
    expect(sessionIdOf(token({ sub: 'x' }))).toBeNull();
    expect(sessionIdOf(token({ session_id: 'not-a-uuid' }))).toBeNull();
    expect(sessionIdOf('garbage')).toBeNull();
  });
});

describe('devices routes', () => {
  it.each([['GET', '/account/devices'], ['DELETE', `/account/sessions/${OTHER}`], ['POST', '/account/sessions/revoke-others'], ['DELETE', `/account/push-devices/${DEVICE}`]] as const)('%s %s needs a login', async (method, url) => {
    expect((await call(method, url, undefined, method === 'POST' ? {} : undefined)).statusCode).toBe(401);
  });

  it('lists sessions with the current one marked, and notification devices of this session', async () => {
    m.repo.sessions.mockResolvedValue([{ id: SESSION, userAgent: 'UA', ip: '1.1.1.1', createdAt: 'a', lastActiveAt: 'b' }, { id: OTHER, userAgent: null, ip: null, createdAt: 'a', lastActiveAt: 'b' }]);
    m.store.listOf.mockResolvedValue([{ id: DEVICE, platform: 'web', userAgent: 'UA', role: 'buyer', isStaff: false, lastSeenAt: null, tokenTail: 'abcdef', sessionId: SESSION }]);
    const r = await call('GET', '/account/devices', 'tok-user');
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.sessions.map((s: { current: boolean }) => s.current)).toEqual([true, false]);
    expect(body.pushDevices[0]).toMatchObject({ id: DEVICE, thisSession: true });
    expect(body.pushAvailable).toBe(true);
  });

  it('refuses to revoke the session in use', async () => {
    const r = await call('DELETE', `/account/sessions/${SESSION}`, 'tok-user');
    expect(r.statusCode).toBe(400);
    expect(m.repo.revoke).not.toHaveBeenCalled();
  });

  it('revokes another session, its notification devices, and audits it', async () => {
    m.repo.revoke.mockResolvedValue(1);
    m.store.removeBySession.mockResolvedValue(1);
    const r = await call('DELETE', `/account/sessions/${OTHER}`, 'tok-user');
    expect(r.statusCode).toBe(200);
    expect(m.repo.revoke).toHaveBeenCalledWith('u1', OTHER);
    expect(m.store.removeBySession).toHaveBeenCalledWith('u1', OTHER);
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'account.session_revoked' }));
  });

  it('answers 404 for a session that is not theirs or already gone', async () => {
    m.repo.revoke.mockResolvedValue(0);
    expect((await call('DELETE', `/account/sessions/${OTHER}`, 'tok-user')).statusCode).toBe(404);
  });

  it('rejects ids that are not uuids or sha256 hashes', async () => {
    expect((await call('DELETE', '/account/sessions/nope', 'tok-user')).statusCode).toBe(400);
    expect((await call('DELETE', '/account/push-devices/short', 'tok-user')).statusCode).toBe(400);
  });

  it('sign out others keeps this session and this browser', async () => {
    m.repo.revokeOthers.mockResolvedValue(2);
    m.store.listOf.mockResolvedValue([{ id: 'x'.repeat(64), sessionId: SESSION }, { id: 'y'.repeat(64), sessionId: OTHER }]);
    m.store.removeAllExcept.mockResolvedValue(1);
    const r = await call('POST', '/account/sessions/revoke-others', 'tok-user', { keepDeviceId: DEVICE });
    expect(r.statusCode).toBe(200);
    expect(r.json().removed).toBe(2);
    expect(m.repo.revokeOthers).toHaveBeenCalledWith('u1', SESSION);
    expect(m.store.removeAllExcept).toHaveBeenCalledWith('u1', ['x'.repeat(64), DEVICE]);
  });

  it('sign out others needs a token with a session id', async () => {
    expect((await call('POST', '/account/sessions/revoke-others', 'tok-nosession', {})).statusCode).toBe(400);
  });

  it('revokes one notification device, 404 when it is not theirs', async () => {
    m.store.revoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await call('DELETE', `/account/push-devices/${DEVICE}`, 'tok-user')).statusCode).toBe(200);
    expect((await call('DELETE', `/account/push-devices/${DEVICE}`, 'tok-user')).statusCode).toBe(404);
    expect(m.store.revoke).toHaveBeenCalledWith('u1', DEVICE);
  });
});
