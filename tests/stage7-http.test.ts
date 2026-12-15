import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const ID = '11111111-1111-4111-8111-111111111111';
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-suspended': { userId: 's3', email: 'p@x.com', role: 'seller', business: { id: 'b3', status: 'suspended' } },
  'tok-banned': { userId: 's2', email: 'b@x.com', role: 'seller', business: { id: 'b2', status: 'banned' } },
};

const m = vi.hoisted(() => ({
  sellers: { profile: vi.fn(), products: vi.fn() },
  analytics: { overview: vi.fn() },
  inventory: { list: vi.fn(), alerts: vi.fn(), movements: vi.fn(), setStock: vi.fn() },
}));
vi.mock('../src/modules/sellers/service.js', () => ({ sellersService: m.sellers }));
vi.mock('../src/modules/analytics/service.js', () => ({ analyticsService: m.analytics }));
vi.mock('../src/modules/inventory/service.js', async (orig) => ({ ...(await orig<object>()), inventoryService: m.inventory }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.7.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'PATCH', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });
beforeEach(() => { for (const g of Object.values(m)) for (const f of Object.values(g)) (f as ReturnType<typeof vi.fn>).mockReset(); });

describe('public storefront', () => {
  it('needs no sign in, strips the @ and caches at the edge', async () => {
    m.sellers.profile.mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', username: 'drexx', storeName: 'Drexx', logoUrl: null, bannerUrl: null, bio: null, kind: 'merchant', badge: 'merchant', active: true, joinedAt: '2026-01-01', productCount: 3, soldCount: 9, rating: null });
    const r = await call('GET', '/catalog/sellers/@Drexx');
    expect(r.statusCode).toBe(200);
    expect(m.sellers.profile).toHaveBeenCalledWith('drexx');
    expect(r.headers['cache-control']).toContain('s-maxage');
    expect(r.json().seller.rating).toBeNull();
  });
  it('pages 20 at a time by default and passes the cursor and sort through', async () => {
    m.sellers.products.mockResolvedValue({ items: [], nextCursor: null });
    expect((await call('GET', '/catalog/sellers/drexx/products')).statusCode).toBe(200);
    expect(m.sellers.products).toHaveBeenLastCalledWith('drexx', { sort: 'new', limit: 20 });
    await call('GET', '/catalog/sellers/drexx/products?sort=price_asc&cursor=abc&limit=20&q=bag');
    expect(m.sellers.products).toHaveBeenLastCalledWith('drexx', { sort: 'price_asc', limit: 20, cursor: 'abc', q: 'bag' });
  });
  it('rejects bad input before the service runs', async () => {
    expect((await call('GET', '/catalog/sellers/x')).statusCode).toBe(400);
    expect((await call('GET', '/catalog/sellers/drexx/products?limit=500')).statusCode).toBe(400);
    expect((await call('GET', '/catalog/sellers/drexx/products?sort=random')).statusCode).toBe(400);
    expect(m.sellers.profile).not.toHaveBeenCalled();
    expect(m.sellers.products).not.toHaveBeenCalled();
  });
  it('maps a missing store to 404', async () => {
    const { notFound } = await import('../src/lib/errors.js');
    m.sellers.profile.mockRejectedValue(notFound('Store not found'));
    expect((await call('GET', '/catalog/sellers/nobody')).statusCode).toBe(404);
  });
});

describe('seller routes: access', () => {
  it.each([
    ['GET', '/seller/analytics/overview'], ['GET', '/seller/inventory'], ['GET', '/seller/inventory/alerts'],
    ['GET', `/seller/inventory/products/${ID}/movements`], ['PATCH', '/seller/inventory/stock'],
  ] as const)('%s %s: guests get 401, buyers 403, banned sellers 403', async (method, url) => {
    expect((await call(method, url, undefined, {})).statusCode).toBe(401);
    expect((await call(method, url, 'tok-user', {})).statusCode).toBe(403);
    expect((await call(method, url, 'tok-banned', {})).statusCode).toBe(403);
  });
  it('suspended sellers can still read their dashboard and stock', async () => {
    m.analytics.overview.mockResolvedValue(null);
    m.inventory.alerts.mockResolvedValue({ items: [] });
    expect((await call('GET', '/seller/inventory/alerts', 'tok-suspended')).statusCode).toBe(200);
    expect(m.inventory.alerts).toHaveBeenCalledWith({ userId: 's3', businessId: 'b3' });
  });
});

describe('analytics overview', () => {
  it('validates the days and hands the business id from the token, never from the query', async () => {
    expect((await call('GET', '/seller/analytics/overview?from=2026-02-30', 'tok-seller')).statusCode).toBe(400);
    expect((await call('GET', '/seller/analytics/overview?from=yesterday', 'tok-seller')).statusCode).toBe(400);
    expect(m.analytics.overview).not.toHaveBeenCalled();
    m.analytics.overview.mockResolvedValue({
      range: { from: '2026-12-01', to: '2026-12-03', days: 3 }, previousRange: { from: '2026-11-28', to: '2026-11-30' },
      totals: { grossKobo: 1, feesKobo: 0, refundsKobo: 0, netKobo: 1, orders: 1, itemsSold: 1, averageOrderKobo: 1 },
      previous: { grossKobo: 0, feesKobo: 0, refundsKobo: 0, netKobo: 0, orders: 0, itemsSold: 0, averageOrderKobo: 0 },
      series: [], orderStatus: [], categories: [], topProducts: [],
      escrow: { heldKobo: 0, disputedKobo: 0, heldCount: 0, disputedCount: 0, nextReleaseAt: null },
    });
    const r = await call('GET', '/seller/analytics/overview?from=2026-12-01&to=2026-12-03&businessId=evil', 'tok-seller');
    expect(r.statusCode).toBe(200);
    expect(m.analytics.overview).toHaveBeenCalledWith('b1', { from: '2026-12-01', to: '2026-12-03' });
  });
});

describe('inventory routes', () => {
  it('lists with a default tab and page size, and rejects an unknown tab', async () => {
    m.inventory.list.mockResolvedValue({ items: [], nextCursor: null, counts: { all: 0, low: 0, out: 0, untracked: 0 } });
    expect((await call('GET', '/seller/inventory', 'tok-seller')).statusCode).toBe(200);
    expect(m.inventory.list).toHaveBeenCalledWith({ userId: 's1', businessId: 'b1' }, { filter: 'all', limit: 20 });
    expect((await call('GET', '/seller/inventory?filter=weird', 'tok-seller')).statusCode).toBe(400);
  });
  it('rejects a bad bulk edit before touching stock', async () => {
    for (const body of [{}, { updates: [] }, { updates: [{ productId: 'x', quantity: 1 }] }, { updates: [{ productId: ID, quantity: -2 }] }]) {
      expect((await call('PATCH', '/seller/inventory/stock', 'tok-seller', body)).statusCode).toBe(400);
    }
    expect(m.inventory.setStock).not.toHaveBeenCalled();
  });
  it('applies a valid bulk edit for the signed in seller', async () => {
    m.inventory.setStock.mockResolvedValue({ updated: [{ productId: ID, variationValueId: null, quantity: 5 }], changed: 1 });
    const r = await call('PATCH', '/seller/inventory/stock', 'tok-seller', { updates: [{ productId: ID, quantity: 5, note: 'Recount' }] });
    expect(r.statusCode).toBe(200);
    expect(m.inventory.setStock).toHaveBeenCalledWith({ userId: 's1', businessId: 'b1' }, [{ productId: ID, quantity: 5, note: 'Recount' }]);
  });
  it('maps the service refusals to their status codes', async () => {
    const { unprocessable, notFound } = await import('../src/lib/errors.js');
    m.inventory.setStock.mockRejectedValue(unprocessable('NOT_TRACKED', 'Track it first'));
    const bad = await call('PATCH', '/seller/inventory/stock', 'tok-seller', { updates: [{ productId: ID, quantity: 5 }] });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.code).toBe('NOT_TRACKED');
    m.inventory.movements.mockRejectedValue(notFound('Product not found'));
    expect((await call('GET', `/seller/inventory/products/${ID}/movements`, 'tok-seller')).statusCode).toBe(404);
  });
});
