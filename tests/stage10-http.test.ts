/** HTTP tests for Stage 10: who may call the notification and moderation routes, and what they validate. Services are mocked. */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const ID = '11111111-1111-4111-8111-111111111111';
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};
const m = vi.hoisted(() => ({
  notifications: { list: vi.fn(), unread: vi.fn(), markRead: vi.fn(), registerDevice: vi.fn(), removeDevice: vi.fn(), dispatch: vi.fn() },
  moderation: { businesses: vi.fn(), business: vi.fn(), move: vi.fn(), reports: vi.fn(), handleReport: vi.fn(), audit: vi.fn() },
}));
vi.mock('../src/modules/notifications/service.js', () => ({ notificationsService: m.notifications }));
vi.mock('../src/modules/moderation/service.js', () => ({ moderationService: m.moderation }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.10.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe('notifications', () => {
  it('needs an account', async () => {
    for (const [method, url] of [['GET', '/notifications'], ['GET', '/notifications/unread-count'], ['POST', '/notifications/read'], ['POST', '/notifications/devices'], ['DELETE', '/notifications/devices']] as const) {
      expect((await call(method, url, undefined, method === 'GET' ? undefined : {})).statusCode, `${method} ${url}`).toBe(401);
    }
  });
  it('lists my notifications with the caller id, never one from the request', async () => {
    m.notifications.list.mockResolvedValue({ items: [], nextCursor: null, unread: 0 });
    expect((await call('GET', '/notifications?limit=10&unread=true', 'tok-seller')).statusCode).toBe(200);
    expect(m.notifications.list).toHaveBeenCalledWith('s1', expect.objectContaining({ limit: 10, unread: true }));
    expect((await call('GET', '/notifications?limit=500', 'tok-user')).statusCode).toBe(400);
  });
  it('marks read by ids or all, and registers devices', async () => {
    m.notifications.markRead.mockResolvedValue({ ok: true });
    expect((await call('POST', '/notifications/read', 'tok-user', {})).statusCode).toBe(400);
    expect((await call('POST', '/notifications/read', 'tok-user', { all: true })).statusCode).toBe(200);
    expect((await call('POST', '/notifications/read', 'tok-user', { ids: [ID] })).statusCode).toBe(200);
    m.notifications.registerDevice.mockResolvedValue({ ok: true });
    expect((await call('POST', '/notifications/devices', 'tok-user', { token: 'short' })).statusCode).toBe(400);
    expect((await call('POST', '/notifications/devices', 'tok-user', { token: 'x'.repeat(60), platform: 'web' })).statusCode).toBe(200);
    expect((await call('POST', '/notifications/devices', 'tok-user', { token: 'x'.repeat(60), platform: 'toaster' })).statusCode).toBe(400);
  });
});

describe('moderation', () => {
  const admin = [
    ['GET', '/admin/businesses'], ['GET', `/admin/businesses/${ID}`], ['POST', `/admin/businesses/${ID}/approve`], ['POST', `/admin/businesses/${ID}/suspend`], ['POST', `/admin/businesses/${ID}/ban`],
    ['POST', `/admin/businesses/${ID}/restore`], ['GET', '/admin/reports'], ['POST', `/admin/reports/${ID}`], ['GET', '/admin/audit'],
  ] as const;
  it('is for admins only', async () => {
    for (const [method, url] of admin) {
      const body = method === 'POST' ? {} : undefined;
      expect((await call(method, url, undefined, body)).statusCode, `anon ${method} ${url}`).toBe(401);
      expect((await call(method, url, 'tok-seller', body)).statusCode, `seller ${method} ${url}`).toBe(403);
      expect((await call(method, url, 'tok-user', body)).statusCode, `user ${method} ${url}`).toBe(403);
    }
  });
  it('validates suspend, ban, report actions and filters', async () => {
    expect((await call('POST', `/admin/businesses/${ID}/suspend`, 'tok-admin', {})).statusCode).toBe(400);
    expect((await call('POST', `/admin/businesses/${ID}/suspend`, 'tok-admin', { reason: 'Fake goods', durationDays: 400 })).statusCode).toBe(400);
    expect((await call('POST', `/admin/businesses/${ID}/ban`, 'tok-admin', { reason: 'x' })).statusCode).toBe(400);
    expect((await call('POST', `/admin/businesses/not-a-uuid/restore`, 'tok-admin')).statusCode).toBe(400);
    expect((await call('POST', `/admin/reports/${ID}`, 'tok-admin', { action: 'delete' })).statusCode).toBe(400);
    expect((await call('POST', `/admin/reports/${ID}`, 'tok-admin', { action: 'takedown' })).statusCode).toBe(400);
    expect((await call('GET', '/admin/reports?status=weird', 'tok-admin')).statusCode).toBe(400);
    expect((await call('GET', '/admin/audit?area=Bad-Area', 'tok-admin')).statusCode).toBe(400);
  });
  it('passes the admin identity to the service', async () => {
    m.moderation.move.mockResolvedValue({ business: { id: ID, storeName: 'S', username: 's', kind: 'merchant', status: 'suspended', badge: null, ownerEmail: null, ownerName: null, statusReason: 'Fake goods', suspendedUntil: null, blockPublishing: true, statusChangedAt: null, openReports: 0, createdAt: '2026-01-01T00:00:00.000Z' } });
    const r = await call('POST', `/admin/businesses/${ID}/suspend`, 'tok-admin', { reason: 'Fake goods', blockPublishing: true });
    expect(r.statusCode).toBe(200);
    expect(m.moderation.move).toHaveBeenCalledWith(ID, { to: 'suspended', reason: 'Fake goods', durationDays: null, blockPublishing: true }, { id: 'a1', email: 'a@x.com' });
    m.moderation.handleReport.mockResolvedValue({ ok: true, closed: 2, tookDown: true });
    expect((await call('POST', `/admin/reports/${ID}`, 'tok-admin', { action: 'takedown', note: 'Counterfeit' })).statusCode).toBe(200);
  });
});
