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
  lodges: { browse: vi.fn(), detail: vi.fn(), list: vi.fn(), create: vi.fn(), changeStatus: vi.fn(), queue: vi.fn() },
  escrow: { start: vi.fn(), view: vi.fn(), confirm: vi.fn(), openDispute: vi.fn(), resolve: vi.fn(), listAdmin: vi.fn(), listMine: vi.fn() },
}));
vi.mock('../src/modules/lodges/service.js', () => ({ lodgesService: m.lodges }));
vi.mock('../src/modules/escrow/service.js', () => ({ escrowService: m.escrow }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.8.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe('public lodges', () => {
  it('needs no sign in and caches the list briefly', async () => {
    m.lodges.browse.mockResolvedValue({ items: [], nextCursor: null });
    const r = await call('GET', '/catalog/lodges?zone=Ifite&sort=price_asc');
    expect(r.statusCode).toBe(200);
    expect(m.lodges.browse).toHaveBeenLastCalledWith(expect.objectContaining({ zone: 'Ifite', sort: 'price_asc', limit: 20 }));
    expect(r.headers['cache-control']).toContain('max-age=15');
  });
  it('rejects bad filters before the service runs', async () => {
    expect((await call('GET', '/catalog/lodges?sort=random')).statusCode).toBe(400);
    expect((await call('GET', '/catalog/lodges?minPrice=500&maxPrice=100')).statusCode).toBe(400);
    expect((await call('GET', '/catalog/lodges?limit=500')).statusCode).toBe(400);
    expect((await call('GET', '/catalog/lodges/Not_A_Slug')).statusCode).toBe(400);
  });
  it('never caches a single lodge page (availability is personal)', async () => {
    m.lodges.detail.mockResolvedValue({ id: ID });
    const r = await call('GET', '/catalog/lodges/nice-room-abc123');
    expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe('seller lodges', () => {
  it('turns guests away with 401 and buyers with 403, before validating the body', async () => {
    expect((await call('POST', '/seller/lodges', undefined, { annualRentKobo: -5 })).statusCode).toBe(401);
    expect((await call('POST', '/seller/lodges', 'tok-user', {})).statusCode).toBe(403);
    expect((await call('GET', '/seller/lodges', 'tok-admin')).statusCode).toBe(403);
  });
  it('accepts an empty draft and rejects nonsense amounts and a second video', async () => {
    m.lodges.create.mockResolvedValue({ id: ID, slug: 'x-abc123', title: 'Untitled lodge', description: '', status: 'draft', roomType: null, annualRentKobo: 0, cautionFeeKobo: 0, agencyFeeKobo: 0, totalKobo: 0, state: null, institution: null, campus: null, zone: null, address: null, amenities: [], coverUrl: null, zoneId: null, media: [], rejectionReason: null, submittedAt: null, publishedAt: null, expiresAt: null, createdAt: 'x', updatedAt: 'x', publishIssues: [], escrow: null });
    expect((await call('POST', '/seller/lodges', 'tok-seller', {})).statusCode).toBe(201);
    expect((await call('POST', '/seller/lodges', 'tok-seller', { annualRentKobo: -1 })).statusCode).toBe(400);
    expect((await call('POST', '/seller/lodges', 'tok-seller', { media: [{ kind: 'video', url: 'https://x.test/a.mp4' }, { kind: 'video', url: 'https://x.test/b.mp4' }] })).statusCode).toBe(400);
    expect((await call('POST', `/seller/lodges/${ID}/status`, 'tok-seller', { action: 'explode' })).statusCode).toBe(400);
  });
});

describe('escrow routes', () => {
  const body = { lodgeId: ID, contactName: 'Carol A', contactPhone: '08012345678', acceptTerms: true, idempotencyKey: 'key-123456789' };
  it('needs an account to pay for a lodge', async () => {
    expect((await call('POST', '/lodges/checkout', undefined, body)).statusCode).toBe(401);
    m.escrow.start.mockResolvedValue({ escrowId: ID, reference: 'lgd_x', authorizationUrl: 'https://pay.test/x', totalKobo: 100 });
    expect((await call('POST', '/lodges/checkout', 'tok-user', body)).statusCode).toBe(200);
  });
  it('insists on the agreement and a real phone number', async () => {
    expect((await call('POST', '/lodges/checkout', 'tok-user', { ...body, acceptTerms: false })).statusCode).toBe(400);
    expect((await call('POST', '/lodges/checkout', 'tok-user', { ...body, acceptTerms: undefined })).statusCode).toBe(400);
    expect((await call('POST', '/lodges/checkout', 'tok-user', { ...body, contactPhone: 'call me' })).statusCode).toBe(400);
    expect((await call('POST', '/lodges/checkout', 'tok-user', { ...body, extra: 1 })).statusCode).toBe(400);
  });
  it('keeps the resolve and queue routes for admins', async () => {
    expect((await call('POST', `/admin/escrows/${ID}/resolve`, undefined, { outcome: 'release', note: 'fine to release' })).statusCode).toBe(401);
    expect((await call('POST', `/admin/escrows/${ID}/resolve`, 'tok-seller', { outcome: 'release', note: 'fine to release' })).statusCode).toBe(403);
    expect((await call('GET', '/admin/escrows', 'tok-user')).statusCode).toBe(403);
  });
  it('validates a decision', async () => {
    expect((await call('POST', `/admin/escrows/${ID}/resolve`, 'tok-admin', { outcome: 'give-it-away', note: 'fine to release' })).statusCode).toBe(400);
    expect((await call('POST', `/admin/escrows/${ID}/resolve`, 'tok-admin', { outcome: 'release', note: 'no' })).statusCode).toBe(400);
    expect((await call('POST', `/admin/escrows/${ID}/resolve`, 'tok-admin', { outcome: 'partial_refund', refundKobo: -4, note: 'a proper note' })).statusCode).toBe(400);
  });
  it('wants a real reason to open a dispute and photos as links', async () => {
    expect((await call('POST', `/escrows/${ID}/dispute`, 'tok-user', { reason: 'bad' })).statusCode).toBe(400);
    expect((await call('POST', `/escrows/${ID}/dispute`, 'tok-user', { reason: 'The room is not as shown', photos: ['not a url'] })).statusCode).toBe(400);
    expect((await call('POST', `/escrows/${ID}/dispute`, undefined, { reason: 'The room is not as shown' })).statusCode).toBe(401);
  });
  it('guards the booking reads', async () => {
    expect((await call('GET', `/escrows/${ID}`)).statusCode).toBe(401);
    expect((await call('GET', '/escrows/not-a-uuid', 'tok-user')).statusCode).toBe(400);
    expect((await call('GET', '/seller/escrows', 'tok-user')).statusCode).toBe(403);
  });
});
