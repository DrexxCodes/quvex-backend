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
  verification: { me: vi.fn(), submit: vi.fn(), queue: vi.fn(), review: vi.fn(), decide: vi.fn(), deleteMyDocs: vi.fn(), upgradeAlumni: vi.fn(), adminDeleteDocs: vi.fn() },
  roommates: { browse: vi.fn(), byRef: vi.fn(), listMine: vi.fn(), getMine: vi.fn(), create: vi.fn(), update: vi.fn(), act: vi.fn(), contact: vi.fn(), report: vi.fn(), queue: vi.fn(), review: vi.fn(), decide: vi.fn() },
  locations: { listActive: vi.fn(), listAll: vi.fn(), create: vi.fn(), update: vi.fn() },
  lodges: { browse: vi.fn(), detail: vi.fn(), list: vi.fn(), create: vi.fn(), changeStatus: vi.fn(), queue: vi.fn(), contact: vi.fn() },
}));
vi.mock('../src/modules/verification/service.js', () => ({ verificationService: m.verification, isOwnPhoto: () => true }));
vi.mock('../src/modules/roommates/service.js', () => ({ roommatesService: m.roommates }));
vi.mock('../src/modules/locations/service.js', () => ({ locationsService: m.locations }));
vi.mock('../src/modules/lodges/service.js', () => ({ lodgesService: m.lodges }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.9.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe('locations', () => {
  it('lists the picker publicly and caches it for a minute', async () => {
    m.locations.listActive.mockResolvedValue([{ id: ID, kind: 'state', parentId: null, name: 'Anambra', sortOrder: 0 }]);
    const r = await call('GET', '/locations');
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toContain('max-age=60');
  });
  it('keeps management for admins and validates the parent rule', async () => {
    expect((await call('GET', '/admin/locations')).statusCode).toBe(401);
    expect((await call('GET', '/admin/locations', 'tok-seller')).statusCode).toBe(403);
    expect((await call('POST', '/admin/locations', 'tok-admin', { kind: 'zone', name: 'Ifite' })).statusCode).toBe(400);
    expect((await call('POST', '/admin/locations', 'tok-admin', { kind: 'state', parentId: ID, name: 'Anambra' })).statusCode).toBe(400);
    expect((await call('PATCH', `/admin/locations/${ID}`, 'tok-admin', {})).statusCode).toBe(400);
    expect((await call('PATCH', `/admin/locations/${ID}`, 'tok-admin', { moveTo: ID })).statusCode).toBe(400);
  });
});

describe('verification', () => {
  const body = { kind: 'student', idType: 'student_id', idPath: `${ID}/a.jpg`, selfiePath: `${ID}/b.jpg`, consent: true };
  it('needs an account', async () => {
    expect((await call('GET', '/verification/me')).statusCode).toBe(401);
    expect((await call('POST', '/verification', undefined, body)).statusCode).toBe(401);
    expect((await call('DELETE', '/verification/documents')).statusCode).toBe(401);
  });
  it('insists on the privacy consent and a known document type', async () => {
    expect((await call('POST', '/verification', 'tok-user', { ...body, consent: false })).statusCode).toBe(400);
    expect((await call('POST', '/verification', 'tok-user', { ...body, consent: undefined })).statusCode).toBe(400);
    expect((await call('POST', '/verification', 'tok-user', { ...body, idType: 'library_card' })).statusCode).toBe(400);
    expect((await call('POST', '/verification', 'tok-user', { ...body, extra: 1 })).statusCode).toBe(400);
    m.verification.submit.mockResolvedValue({ id: ID, kind: 'student', status: 'pending', idType: 'student_id', rejectionReason: null, createdAt: 'x', decidedAt: null, purgeAt: null, docsDeleted: false });
    expect((await call('POST', '/verification', 'tok-user', body)).statusCode).toBe(201);
  });
  it('keeps the review queue and photos for admins', async () => {
    expect((await call('GET', '/admin/verifications', 'tok-user')).statusCode).toBe(403);
    expect((await call('GET', `/admin/verifications/${ID}`, 'tok-seller')).statusCode).toBe(403);
    expect((await call('POST', `/admin/verifications/${ID}/approve`)).statusCode).toBe(401);
    expect((await call('POST', `/admin/verifications/${ID}/delete-documents`, 'tok-user')).statusCode).toBe(403);
  });
  it('needs a reason to reject', async () => {
    expect((await call('POST', `/admin/verifications/${ID}/reject`, 'tok-admin', {})).statusCode).toBe(400);
    expect((await call('POST', `/admin/verifications/${ID}/reject`, 'tok-admin', { reason: 'no' })).statusCode).toBe(400);
    m.verification.decide.mockResolvedValue({ ok: true, status: 'rejected' });
    expect((await call('POST', `/admin/verifications/${ID}/reject`, 'tok-admin', { reason: 'The ID is blurry' })).statusCode).toBe(200);
  });
  it('validates the queue filter and the alumni location', async () => {
    expect((await call('GET', '/admin/verifications?status=weird', 'tok-admin')).statusCode).toBe(400);
    expect((await call('POST', '/verification/alumni', 'tok-user', { locationId: 'nope' })).statusCode).toBe(400);
  });
});

describe('roommates', () => {
  const body = { zoneId: ID, apartmentArea: 'Opposite Ifite junction', moveInDate: '2027-01-15', ownGender: 'female', preferredGender: 'any', rentSplitKobo: 8_000_000, apartmentPaid: true, contactPhone: '08012345678', photos: ['https://x.test/a.webp'] };
  it('serves the feed to everyone and rejects odd filters', async () => {
    m.roommates.browse.mockResolvedValue({ items: [], nextCursor: null });
    const r = await call('GET', '/roommates?lookingAs=female&minBudget=100');
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toContain('max-age=15');
    expect((await call('GET', '/roommates?gender=other')).statusCode).toBe(400);
    expect((await call('GET', '/roommates?minBudget=500&maxBudget=100')).statusCode).toBe(400);
    expect((await call('GET', '/roommates?moveInFrom=2027-05-01&moveInTo=2027-01-01')).statusCode).toBe(400);
    expect((await call('GET', '/roommates?limit=500')).statusCode).toBe(400);
  });
  it('does not read /roommates/mine as a reference', async () => {
    m.roommates.listMine.mockResolvedValue({ items: [] });
    expect((await call('GET', '/roommates/mine', 'tok-user')).statusCode).toBe(200);
    expect((await call('GET', '/roommates/mine')).statusCode).toBe(401);
    expect((await call('GET', '/roommates/not-a-ref')).statusCode).toBe(400);
  });
  it('wants an account and a paid apartment to post', async () => {
    expect((await call('POST', '/roommates', undefined, body)).statusCode).toBe(401);
    expect((await call('POST', '/roommates', 'tok-user', { ...body, apartmentPaid: false })).statusCode).toBe(400);
    expect((await call('POST', '/roommates', 'tok-user', { ...body, apartmentPaid: undefined })).statusCode).toBe(400);
    expect((await call('POST', '/roommates', 'tok-user', { ...body, photos: [] })).statusCode).toBe(400);
    expect((await call('POST', '/roommates', 'tok-user', { ...body, photos: Array(6).fill('https://x.test/a.webp').map((u, i) => `${u}?${i}`) })).statusCode).toBe(400);
    expect((await call('POST', '/roommates', 'tok-user', { ...body, contactPhone: 'call me' })).statusCode).toBe(400);
    expect((await call('POST', '/roommates', 'tok-user', { ...body, moveInDate: 'tomorrow' })).statusCode).toBe(400);
  });
  it('keeps contact for signed-in people', async () => {
    expect((await call('POST', '/roommates/RM-ABC234/contact')).statusCode).toBe(401);
    m.roommates.contact.mockResolvedValue({ phone: '0801', whatsapp: null, message: 'hi' });
    expect((await call('POST', '/roommates/RM-ABC234/contact', 'tok-user')).statusCode).toBe(200);
    expect((await call('POST', '/roommates/abc/contact', 'tok-user')).statusCode).toBe(400);
  });
  it('takes reports from signed-in people only, with a known reason', async () => {
    expect((await call('POST', '/reports', undefined, { targetType: 'lodge', targetId: ID, reason: 'scam' })).statusCode).toBe(401);
    expect((await call('POST', '/reports', 'tok-user', { targetType: 'lodge', targetId: ID, reason: 'rude' })).statusCode).toBe(400);
    expect((await call('POST', '/reports', 'tok-user', { targetType: 'order', targetId: ID, reason: 'scam' })).statusCode).toBe(400);
    m.roommates.report.mockResolvedValue(undefined);
    expect((await call('POST', '/reports', 'tok-user', { targetType: 'lodge', targetId: ID, reason: 'scam' })).statusCode).toBe(201);
  });
  it('keeps approvals and reports for admins', async () => {
    expect((await call('GET', '/admin/roommates', 'tok-seller')).statusCode).toBe(403);
    expect((await call('POST', `/admin/roommates/${ID}/approve`, 'tok-user')).statusCode).toBe(403);
    expect((await call('POST', `/admin/roommates/${ID}/reject`, 'tok-admin', {})).statusCode).toBe(400);
  });
});

describe('lodge contact', () => {
  it('needs an account and the ticked agreement', async () => {
    expect((await call('POST', `/catalog/lodges/${ID}/contact`, undefined, { agree: true })).statusCode).toBe(401);
    expect((await call('POST', `/catalog/lodges/${ID}/contact`, 'tok-user', { agree: false })).statusCode).toBe(400);
    expect((await call('POST', `/catalog/lodges/${ID}/contact`, 'tok-user', {})).statusCode).toBe(400);
    m.lodges.contact.mockResolvedValue({ phone: '0801', whatsapp: null, message: 'hi' });
    expect((await call('POST', `/catalog/lodges/${ID}/contact`, 'tok-user', { agree: true })).statusCode).toBe(200);
  });
  it('accepts the zone filters on the browse', async () => {
    m.lodges.browse.mockResolvedValue({ items: [], nextCursor: null });
    expect((await call('GET', `/catalog/lodges?zoneId=${ID}&campusId=${ID}`)).statusCode).toBe(200);
    expect((await call('GET', '/catalog/lodges?zoneId=ifite')).statusCode).toBe(400);
  });
});
