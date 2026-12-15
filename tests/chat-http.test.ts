/** HTTP tests for chat: who may call the routes and what they validate. The service is mocked. */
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
const svc = vi.hoisted(() => ({
  chat: Object.fromEntries(['list', 'unread', 'start', 'detail', 'messages', 'send', 'read', 'mute', 'createRoom', 'addMembers', 'preview', 'join', 'leave', 'removeMember', 'rename', 'invite', 'report', 'catalog', 'attachment', 'profile', 'evidence'].map((k) => [k, vi.fn()])),
}));
vi.mock('../src/modules/chat/service.js', () => ({ chatService: svc.chat }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.20.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe('chat access', () => {
  it('needs an account', async () => {
    for (const [method, url] of [['GET', '/chat/conversations'], ['GET', '/chat/unread-count'], ['POST', '/chat/conversations'], ['GET', `/chat/conversations/${ID}`], ['POST', `/chat/conversations/${ID}/messages`], ['POST', '/chat/rooms'], ['GET', '/chat/catalog?kind=product']] as const) {
      expect((await call(method, url, undefined, method === 'GET' ? undefined : {})).statusCode, `${method} ${url}`).toBe(401);
    }
  });
  it('is open to admins, who are users with extra powers and may chat with sellers too', async () => {
    svc.chat.list!.mockResolvedValue({ items: [], nextCursor: null, unread: 0, canAttach: false });
    svc.chat.unread!.mockResolvedValue({ unread: 0 });
    expect((await call('GET', '/chat/conversations', 'tok-admin')).statusCode).toBe(200);
    expect(svc.chat.list).toHaveBeenCalledWith('a1', expect.anything());
    expect((await call('GET', '/chat/unread-count', 'tok-admin')).statusCode).toBe(200);
  });
  it('lists with the caller id, never one from the request', async () => {
    svc.chat.list!.mockResolvedValue({ items: [], nextCursor: null, unread: 0, canAttach: false });
    expect((await call('GET', '/chat/conversations?limit=10', 'tok-user')).statusCode).toBe(200);
    expect(svc.chat.list).toHaveBeenCalledWith('u1', expect.objectContaining({ limit: 10 }));
    expect((await call('GET', '/chat/conversations?limit=500', 'tok-user')).statusCode).toBe(400);
  });
});

describe('chat validation', () => {
  it('opens a chat only from a known kind of target', async () => {
    svc.chat.start!.mockResolvedValue({ conversation: { id: ID } });
    expect((await call('POST', '/chat/conversations', 'tok-user', { target: { type: 'user', id: ID } })).statusCode).toBe(400);
    expect((await call('POST', '/chat/conversations', 'tok-user', { target: { type: 'product', id: 'nope' } })).statusCode).toBe(400);
    expect((await call('POST', '/chat/conversations', 'tok-user', { target: { type: 'product', id: ID }, extra: 1 })).statusCode).toBe(400);
  });
  it('needs a client id and caps the message length', async () => {
    expect((await call('POST', `/chat/conversations/${ID}/messages`, 'tok-user', { body: 'hi' })).statusCode).toBe(400);
    expect((await call('POST', `/chat/conversations/${ID}/messages`, 'tok-user', { clientId: ID, body: 'x'.repeat(2001) })).statusCode).toBe(400);
  });
  it('refuses both cursor and since together', async () => {
    expect((await call('GET', `/chat/conversations/${ID}/messages?cursor=abc&since=2026-01-01T00:00:00Z`, 'tok-user')).statusCode).toBe(400);
  });
  it('validates invite codes and reasons', async () => {
    expect((await call('GET', '/chat/rooms/preview/bad!', 'tok-user')).statusCode).toBe(400);
    expect((await call('POST', '/chat/rooms/join', 'tok-user', { code: 'x' })).statusCode).toBe(400);
    expect((await call('POST', `/chat/conversations/${ID}/report`, 'tok-user', { target: { type: 'room' }, reason: 'because', details: null })).statusCode).toBe(400);
  });
});

describe('chat reports reach admins', () => {
  it('gates the evidence route on the reports scope', async () => {
    const { scopeForRoute } = await import('../src/modules/iam/route-scopes.js');
    expect(scopeForRoute('GET', '/admin/reports/:id/chat')).toBe('reports.view');
    expect((await call('GET', `/admin/reports/${ID}/chat`, 'tok-user')).statusCode).toBe(403);
    svc.chat.evidence!.mockResolvedValue({ evidence: { conversationKind: 'direct', conversationName: null, members: [], messages: [], createdAt: new Date().toISOString() } });
    expect((await call('GET', `/admin/reports/${ID}/chat`, 'tok-admin')).statusCode).toBe(200);
  });
});
