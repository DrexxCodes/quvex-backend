/** HTTP tests: deleting from my list, and the admin message routes (who may call them, what they validate). Services are mocked. */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';

const ID = '11111111-1111-4111-8111-111111111111';
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-super': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
  'tok-viewer': { userId: 'a2', email: 'v@x.com', role: 'admin', business: null, admin: { isSuper: false, active: true, scopes: ['notifications.view'] } },
  'tok-sender': { userId: 'a3', email: 'n@x.com', role: 'admin', business: null, admin: { isSuper: false, active: true, scopes: ['notifications.view', 'notifications.send'] } },
  'tok-none': { userId: 'a4', email: 'z@x.com', role: 'admin', business: null, admin: { isSuper: false, active: true, scopes: ['reports.view'] } },
};
const m = vi.hoisted(() => ({
  n: { list: vi.fn(), unread: vi.fn(), markRead: vi.fn(), registerDevice: vi.fn(), removeDevice: vi.fn(), remove: vi.fn(), removeRead: vi.fn(), send: vi.fn(), sent: vi.fn(), status: vi.fn(), dispatch: vi.fn() },
}));
vi.mock('../src/modules/notifications/service.js', () => ({ notificationsService: m.n }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.20.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe('deleting from my list', () => {
  it('needs an account and a real id', async () => {
    expect((await call('DELETE', `/notifications/${ID}`)).statusCode).toBe(401);
    expect((await call('DELETE', '/notifications/read')).statusCode).toBe(401);
    expect((await call('DELETE', '/notifications/not-a-uuid', 'tok-user')).statusCode).toBe(400);
  });
  it('always deletes as the caller', async () => {
    m.n.remove.mockResolvedValue({ ok: true, removed: 1 });
    m.n.removeRead.mockResolvedValue({ ok: true, removed: 4 });
    expect((await call('DELETE', `/notifications/${ID}`, 'tok-seller')).statusCode).toBe(200);
    expect(m.n.remove).toHaveBeenCalledWith('s1', ID);
    const r = await call('DELETE', '/notifications/read', 'tok-user');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, removed: 4 });
    expect(m.n.removeRead).toHaveBeenCalledWith('u1');
  });
  it('registers a device with the whole login context, so role and staff status reach Firestore', async () => {
    m.n.registerDevice.mockResolvedValue({ ok: true });
    expect((await call('POST', '/notifications/devices', 'tok-seller', { token: 'x'.repeat(60) })).statusCode).toBe(200);
    expect(m.n.registerDevice).toHaveBeenCalledWith(expect.objectContaining({ userId: 's1', role: 'seller', email: 's@x.com' }), 'x'.repeat(60), 'web', expect.any(String), expect.anything());
  });
});

describe('admin messages', () => {
  const send = { target: { type: 'group', group: 'buyers' }, title: 'Sale', body: 'Today only', link: '/categories' };
  it('is for admins holding the right scope', async () => {
    m.n.send.mockResolvedValue({ id: ID, recipients: 3, pushDevices: 2, pushSent: 2, pushError: null });
    m.n.sent.mockResolvedValue({ items: [], nextCursor: null });
    m.n.status.mockResolvedValue({ configured: true, projectId: 'p', firestore: 'ok', devices: { total: 1, buyers: 1, sellers: 0, staff: 0 } });
    expect((await call('POST', '/admin/notifications/send', undefined, send)).statusCode).toBe(401);
    expect((await call('POST', '/admin/notifications/send', 'tok-user', send)).statusCode).toBe(403);
    expect((await call('POST', '/admin/notifications/send', 'tok-seller', send)).statusCode).toBe(403);
    expect((await call('POST', '/admin/notifications/send', 'tok-none', send)).statusCode).toBe(403);
    expect((await call('POST', '/admin/notifications/send', 'tok-viewer', send)).statusCode).toBe(403); // can look, not send
    expect((await call('GET', '/admin/notifications/sent', 'tok-none')).statusCode).toBe(403);
    expect((await call('GET', '/admin/notifications/sent', 'tok-viewer')).statusCode).toBe(200);
    expect((await call('GET', '/admin/notifications/status', 'tok-viewer')).statusCode).toBe(200);
    expect((await call('POST', '/admin/notifications/send', 'tok-sender', send)).statusCode).toBe(200);
    expect((await call('POST', '/admin/notifications/send', 'tok-super', send)).statusCode).toBe(200);
    expect(m.n.send).toHaveBeenCalledWith({ id: 'a3', email: 'n@x.com' }, expect.objectContaining({ title: 'Sale', inApp: true }), expect.anything());
  });
  it('validates the message before anything is sent', async () => {
    m.n.send.mockClear();
    for (const bad of [
      { ...send, target: { type: 'group', group: 'admins' } },
      { ...send, link: 'javascript:alert(1)' },
      { ...send, title: '' },
      { ...send, target: { type: 'user', email: 'not-an-email' } },
      { title: 'x', body: 'y' },
    ]) expect((await call('POST', '/admin/notifications/send', 'tok-super', bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect(m.n.send).not.toHaveBeenCalled();
    expect((await call('POST', '/admin/notifications/send', 'tok-super', { ...send, target: { type: 'user', email: 'ada@x.com' }, link: 'https://example.com/promo', inApp: false })).statusCode).toBe(200);
  });
});
