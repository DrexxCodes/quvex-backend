import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';

const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'pending' } },
  'tok-banned': { userId: 's2', email: 'b@x.com', role: 'seller', business: { id: 'b2', status: 'banned' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

// The repository talks to Postgres; stub the bits the routes under test reach.
vi.mock('../src/modules/auth/repository.js', () => ({
  authRepository: {
    usernameTaken: async (u: string) => u === 'taken_name',
    loadContext: async () => null,
  },
}));

describe('auth plugin and guards', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
    app.get('/t/auth', { preHandler: app.requireAuth }, async (req) => ({ id: req.auth!.userId }));
    app.get('/t/admin', { preHandler: app.requireRole('admin') }, async () => ({ ok: true }));
    app.get('/t/seller', { preHandler: app.requireSeller() }, async () => ({ ok: true }));
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const get = (url: string, token?: string) =>
    app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('treats a missing or unknown token as a guest', async () => {
    expect((await get('/t/auth')).statusCode).toBe(401);
    expect((await get('/t/auth', 'nope')).statusCode).toBe(401);
    expect((await get('/t/auth')).json().error.code).toBe('UNAUTHORIZED');
  });

  it('lets a valid token through', async () => {
    const res = await get('/t/auth', 'tok-user');
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe('u1');
  });

  it('requireRole only admits listed roles', async () => {
    expect((await get('/t/admin', 'tok-user')).statusCode).toBe(403);
    expect((await get('/t/admin', 'tok-seller')).statusCode).toBe(403);
    expect((await get('/t/admin', 'tok-admin')).statusCode).toBe(200);
    expect((await get('/t/admin')).statusCode).toBe(401);
  });

  it('requireSeller needs a business and blocks banned ones', async () => {
    expect((await get('/t/seller', 'tok-user')).statusCode).toBe(403);
    expect((await get('/t/seller', 'tok-admin')).statusCode).toBe(403);
    expect((await get('/t/seller', 'tok-banned')).statusCode).toBe(403);
    expect((await get('/t/seller', 'tok-seller')).statusCode).toBe(200);
  });

  it('protects the real /auth routes', async () => {
    expect((await get('/auth/me')).statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/auth/seller/onboard', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('validates onboarding input after auth', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/seller/onboard',
      headers: { authorization: 'Bearer tok-user' },
      payload: { storeName: 'A', username: 'no spaces', contactPhone: 'abc' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('username availability', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    app = await buildApp({ authResolver: { resolve: async () => null } });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const check = async (username: string) => (await app.inject({ method: 'GET', url: `/auth/username-available?username=${encodeURIComponent(username)}` })).json();

  it('accepts free names, with or without @ and any case', async () => {
    expect(await check('@Fresh_Store')).toEqual({ available: true, reason: null });
  });
  it('rejects bad format, reserved and taken names', async () => {
    expect((await check('ab')).available).toBe(false);
    expect((await check('has space')).available).toBe(false);
    expect((await check('admin')).reason).toMatch(/reserved/);
    expect((await check('taken_name')).reason).toMatch(/taken/);
  });
});
