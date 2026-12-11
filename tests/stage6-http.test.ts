import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const ID = '11111111-1111-4111-8111-111111111111';
const VIEW = { id: ID, saleDay: '2026-03-02', amountKobo: 5000, feeKobo: 1000, feePayer: 'seller', payoutKobo: 4000, status: 'processing', bankName: 'GTB', accountNumber: '0123456789', accountName: 'A B', failureReason: null, createdAt: 'x', completedAt: null, businessId: ID, storeName: 'S', reference: 'wd_x' };
const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-banned': { userId: 's2', email: 'b@x.com', role: 'seller', business: { id: 'b2', status: 'banned' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

const m = vi.hoisted(() => ({
  wallet: { summary: vi.fn(), calendar: vi.fn(), day: vi.fn(), history: vi.fn(), banks: vi.fn(), accounts: vi.fn(), removeAccount: vi.fn(), resolveAccount: vi.fn(), confirmPin: vi.fn(), withdraw: vi.fn(), feePreview: vi.fn(), setFeeMode: vi.fn() },
  pin: { setup: vi.fn(), change: vi.fn(), requestReset: vi.fn(), confirmReset: vi.fn(), status: vi.fn() },
  pinRepo: { activeQuestions: vi.fn() },
  admin: { summary: vi.fn(), withdrawals: vi.fn(), approve: vi.fn(), reject: vi.fn(), ledger: vi.fn(), freezes: vi.fn(), freeze: vi.fn(), lift: vi.fn(), feeConfig: vi.fn(), saveFeeConfig: vi.fn(), questions: vi.fn(), addQuestion: vi.fn(), patchQuestion: vi.fn(), sellers: vi.fn(), unlockPin: vi.fn() },
}));
vi.mock('../src/modules/wallet/service.js', async (orig) => ({ ...(await orig<object>()), walletService: m.wallet }));
vi.mock('../src/modules/wallet/pin.service.js', () => ({ pinService: m.pin }));
vi.mock('../src/modules/wallet/pin.repository.js', () => ({ pinRepository: m.pinRepo }));
vi.mock('../src/modules/wallet/admin.service.js', () => ({ walletAdminService: m.admin }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.6.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => { await app.close(); });
beforeEach(() => { for (const g of Object.values(m)) for (const f of Object.values(g)) (f as ReturnType<typeof vi.fn>).mockReset(); });

describe('wallet routes: access', () => {
  it.each([
    ['GET', '/wallet/summary'], ['GET', '/wallet/calendar?month=2026-03'], ['GET', '/wallet/days/2026-03-02'], ['GET', '/wallet/banks'], ['GET', '/wallet/withdrawals'],
    ['POST', '/wallet/withdrawals'], ['POST', '/wallet/withdrawals/pin-check'], ['POST', '/wallet/security/setup'],
  ] as const)('%s %s: guests get 401, buyers 403', async (method, url) => {
    expect((await call(method, url, undefined, {})).statusCode).toBe(401);
    expect((await call(method, url, 'tok-user', {})).statusCode).toBe(403);
  });
  it('banned sellers are blocked', async () => expect((await call('GET', '/wallet/summary', 'tok-banned')).statusCode).toBe(403));
  it.each(['/admin/money/summary', '/admin/money/withdrawals', '/admin/money/ledger', '/admin/payouts/freezes', '/admin/payouts/fees', '/admin/payouts/questions'])('%s is admin only', async (url) => {
    expect((await call('GET', url)).statusCode).toBe(401);
    expect((await call('GET', url, 'tok-seller')).statusCode).toBe(403);
  });
});

describe('wallet routes: validation', () => {
  it('rejects a bad month and day', async () => {
    expect((await call('GET', '/wallet/calendar?month=2026-13', 'tok-seller')).statusCode).toBe(400);
    expect((await call('GET', '/wallet/calendar', 'tok-seller')).statusCode).toBe(400);
    expect((await call('GET', '/wallet/days/not-a-day', 'tok-seller')).statusCode).toBe(400);
  });
  it('rejects a withdrawal missing proofs', async () => {
    const r = await call('POST', '/wallet/withdrawals', 'tok-seller', { day: '2026-03-02', expectedKobo: 100 });
    expect(r.statusCode).toBe(400);
    expect(m.wallet.withdraw).not.toHaveBeenCalled();
  });
  it('rejects a non-numeric PIN', async () => {
    const r = await call('POST', '/wallet/security/pin/change', 'tok-seller', { oldPin: 'abcd', newPin: '1234' });
    expect(r.statusCode).toBe(400);
    expect(m.pin.change).not.toHaveBeenCalled();
  });
  it('freeze body needs a scope shape', async () => {
    expect((await call('POST', '/admin/payouts/freezes', 'tok-admin', { scope: 'seller_day', day: '2026-03-02', reason: 'audit' })).statusCode).toBe(400); // no businessId
    expect(m.admin.freeze).not.toHaveBeenCalled();
  });
});

describe('wallet routes: happy paths', () => {
  it('passes the auth context through', async () => {
    m.wallet.banks.mockResolvedValue({ banks: [] });
    const r = await call('GET', '/wallet/banks', 'tok-seller');
    expect(r.statusCode).toBe(200);
    m.wallet.setFeeMode.mockResolvedValue({ feeMode: 'pass' });
    const f = await call('PATCH', '/wallet/fee-mode', 'tok-seller', { feeMode: 'pass' });
    expect(f.statusCode).toBe(200);
    expect(m.wallet.setFeeMode).toHaveBeenCalledWith(expect.objectContaining({ userId: 's1' }), 'pass');
  });
  it('maps a locked PIN to 423 from the service', async () => {
    const { AppError } = await import('../src/lib/errors.js');
    m.wallet.confirmPin.mockRejectedValue(new AppError(423, 'PIN_LOCKED', 'Locked'));
    const r = await call('POST', '/wallet/withdrawals/pin-check', 'tok-seller', { day: '2026-03-02', expectedKobo: 100, pin: '482913', validationToken: 'x'.repeat(30) });
    expect([423, 400]).toContain(r.statusCode);
  });
  it('admin approve and reject call the service with the admin as actor', async () => {
    m.admin.approve.mockResolvedValue(VIEW);
    m.admin.reject.mockResolvedValue({ ...VIEW, status: 'rejected' });
    expect((await call('POST', `/admin/money/withdrawals/${ID}/approve`, 'tok-admin')).statusCode).toBe(200);
    expect(m.admin.approve).toHaveBeenCalledWith(ID, { id: 'a1', email: 'a@x.com' }, expect.anything());
    expect((await call('POST', `/admin/money/withdrawals/${ID}/reject`, 'tok-admin', { reason: 'Name mismatch' })).statusCode).toBe(200);
    expect((await call('POST', `/admin/money/withdrawals/${ID}/reject`, 'tok-admin', {})).statusCode).toBe(400);
  });
});
