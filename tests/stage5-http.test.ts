import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const ID = '11111111-1111-4111-8111-111111111111';
const KEY = 'whsec_test_signing_key';

const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

const m = vi.hoisted(() => ({
  webhooks: { store: vi.fn(), claim: vi.fn(), finish: vi.fn(), fail: vi.fn(), retryable: vi.fn() },
  payments: { findByReference: vi.fn(), settle: vi.fn(), markFailed: vi.fn() },
  settle: vi.fn(),
  checkout: { start: vi.fn(), verify: vi.fn() },
  orders: { get: vi.fn() },
  refunds: { onProcessed: vi.fn(), onFailed: vi.fn() },
}));
vi.mock('../src/modules/webhooks/repository.js', () => ({ webhooksRepository: m.webhooks, MAX_ATTEMPTS: 8 }));
vi.mock('../src/modules/payments/repository.js', () => ({ paymentsRepository: m.payments }));
vi.mock('../src/modules/checkout/settlement.js', () => ({ settleCheckout: m.settle }));
vi.mock('../src/modules/checkout/service.js', () => ({ checkoutService: m.checkout, MIN_ORDER_KOBO: 10_000 }));
vi.mock('../src/modules/refunds/service.js', async (orig) => ({ ...(await orig<object>()), refundsService: { ...m.refunds } }));
vi.mock('../src/modules/payments/paystack.service.js', async (orig) => ({
  ...(await orig<object>()),
  paystackConfigService: { getWebhookSigningKey: async () => KEY, getSecretKey: async () => null, status: async () => ({ configured: false, mode: null }) },
}));
vi.mock('../src/modules/escrow/refund.js', () => ({ onEscrowRefundProcessed: async () => 'ignored', onEscrowRefundFailed: async () => 'ignored' }));
vi.mock('../src/modules/escrow/settlement.js', () => ({ settleEscrow: vi.fn() }));
vi.mock('../src/modules/orders/repository.js', () => ({ ordersRepository: m.orders }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

let app: FastifyInstance;
let ip = 0;
const addr = () => `10.5.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

async function hook(body: object, signWith: string | null = KEY) {
  const { signBody } = await import('../src/modules/webhooks/signature.js');
  const raw = JSON.stringify(body);
  return app.inject({
    method: 'POST', url: '/webhooks/paystack', remoteAddress: addr(), payload: raw,
    headers: { 'content-type': 'application/json', ...(signWith ? { 'x-paystack-signature': signBody(raw, signWith) } : {}) },
  });
}

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.resetAllMocks();
});

describe('paystack webhook', () => {
  const charge = { event: 'charge.success', data: { reference: 'ord_abc12345', amount: 150_000, currency: 'NGN' } };

  it('rejects a missing or wrong signature and stores nothing', async () => {
    expect((await hook(charge, null)).statusCode).toBe(401);
    expect((await hook(charge, 'someone-elses-key')).statusCode).toBe(401);
    expect(m.webhooks.store).not.toHaveBeenCalled();
  });

  it('stores a signed event, then settles an order payment', async () => {
    m.webhooks.store.mockResolvedValue('evt1');
    m.webhooks.claim.mockResolvedValue({ id: 'evt1', event_type: 'charge.success', reference: 'ord_abc12345', payload: charge, status: 'received', attempts: 1 });
    m.payments.findByReference.mockResolvedValue({ id: 'p1', purpose: 'order', amountKobo: 150_000 });
    const res = await hook(charge);
    expect(res.statusCode).toBe(200);
    expect(m.settle).toHaveBeenCalledWith('ord_abc12345', { status: 'success', amountKobo: 150_000, currency: 'NGN' });
    expect(m.webhooks.finish).toHaveBeenCalledWith('evt1', 'processed');
  });

  it('acknowledges a retried delivery without processing it again', async () => {
    m.webhooks.store.mockResolvedValue(null);
    const res = await hook(charge);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ duplicate: true });
    expect(m.settle).not.toHaveBeenCalled();
  });

  it('a publishing-fee payment with the wrong amount is failed, never credited', async () => {
    m.webhooks.store.mockResolvedValue('evt2');
    m.webhooks.claim.mockResolvedValue({ id: 'evt2', event_type: 'charge.success', reference: 'upl_1', payload: { ...charge, data: { ...charge.data, reference: 'upl_1', amount: 100 } }, status: 'received', attempts: 1 });
    m.payments.findByReference.mockResolvedValue({ id: 'p2', purpose: 'upload_fee', amountKobo: 500_000 });
    await hook({ ...charge, data: { ...charge.data, reference: 'upl_1', amount: 100 } });
    expect(m.payments.markFailed).toHaveBeenCalledWith('upl_1', 'amount_mismatch');
    expect(m.payments.settle).not.toHaveBeenCalled();
  });

  it('a processing error is recorded for the retry job and Paystack still gets 200', async () => {
    m.webhooks.store.mockResolvedValue('evt3');
    m.webhooks.claim.mockResolvedValue({ id: 'evt3', event_type: 'charge.success', reference: 'ord_abc12345', payload: charge, status: 'received', attempts: 1 });
    m.payments.findByReference.mockResolvedValue({ id: 'p1', purpose: 'order', amountKobo: 150_000 });
    m.settle.mockRejectedValue(new Error('db down'));
    const res = await hook(charge);
    expect(res.statusCode).toBe(200);
    expect(m.webhooks.fail).toHaveBeenCalledWith('evt3', 'db down');
  });

  it('refund events go to the refunds service; unknown events are ignored', async () => {
    m.webhooks.store.mockResolvedValue('evt4');
    const refund = { event: 'refund.processed', data: { id: 99, transaction_reference: 'ord_abc12345', amount: 5_000 } };
    m.webhooks.claim.mockResolvedValue({ id: 'evt4', event_type: refund.event, reference: 'ord_abc12345', payload: refund, status: 'received', attempts: 1 });
    m.refunds.onProcessed.mockResolvedValue('processed');
    await hook(refund);
    expect(m.refunds.onProcessed).toHaveBeenCalledWith({ id: 99, transaction_reference: 'ord_abc12345', amount: 5_000 });

    const other = { event: 'transfer.success', data: {} };
    m.webhooks.claim.mockResolvedValue({ id: 'evt4', event_type: other.event, reference: null, payload: other, status: 'received', attempts: 1 });
    await hook(other);
    expect(m.webhooks.finish).toHaveBeenLastCalledWith('evt4', 'ignored');
  });
});

describe('guards and validation', () => {
  const lines = [{ productId: ID, quantity: 1, valueIds: [] }];
  const good = { idempotencyKey: 'key-12345678', items: lines, contact: { name: 'Ada Obi', email: 'ada@x.com', phone: '0801 234 5678' }, delivery: { address: '5 Main Road', city: 'Awka', state: 'Anambra' } };

  it('checkout needs an account: guests get 401 before the body is even checked', async () => {
    m.checkout.start.mockClear();
    expect((await call('POST', '/checkout', undefined, good)).statusCode).toBe(401);
    expect((await call('POST', '/checkout', undefined, { ...good, items: [] })).statusCode).toBe(401);
    expect((await call('POST', '/checkout', 'not-a-real-token', good)).statusCode).toBe(401);
    expect(m.checkout.start).not.toHaveBeenCalled();
  });

  it('a signed-in buyer checks out and the body is validated', async () => {
    m.checkout.start.mockResolvedValue({ checkoutId: ID, reference: 'ord_1234567', authorizationUrl: 'https://paystack.test/x', totalKobo: 50_000, accessToken: 'tok', orders: [] });
    expect((await call('POST', '/checkout', 'tok-user', good)).statusCode).toBe(200);
    expect(m.checkout.start).toHaveBeenCalledWith(contexts['tok-user'], expect.objectContaining({ contact: expect.objectContaining({ phone: '08012345678' }) }));
    expect((await call('POST', '/checkout', 'tok-user', { ...good, items: [] })).statusCode).toBe(400);
    expect((await call('POST', '/checkout', 'tok-user', { ...good, contact: { ...good.contact, email: 'nope' } })).statusCode).toBe(400);
    expect((await call('POST', '/checkout', 'tok-user', { ...good, total: 1 })).statusCode).toBe(400); // prices are never taken from the browser
  });

  it('the return page can still verify a payment without a session', async () => {
    m.checkout.verify.mockResolvedValue({ status: 'pending' });
    expect((await call('POST', '/checkout/verify', undefined, { reference: 'ord_1234567' })).statusCode).not.toBe(401);
  });

  it('buyer, seller and admin screens refuse the wrong people', async () => {
    expect((await call('GET', '/orders')).statusCode).toBe(401);
    expect((await call('GET', '/seller/orders', 'tok-user')).statusCode).toBe(403);
    expect((await call('GET', '/seller/orders')).statusCode).toBe(401);
    expect((await call('GET', '/admin/refunds', 'tok-seller')).statusCode).toBe(403);
    expect((await call('POST', `/admin/orders/${ID}/refund`, 'tok-user', { reason: 'testing' })).statusCode).toBe(403);
    expect((await call('POST', `/seller/refunds/${ID}/decision`, 'tok-user', { approve: false, reason: 'nope nope' })).statusCode).toBe(403);
  });

  it('a seller must give a reason to reject a refund', async () => {
    expect((await call('POST', `/seller/refunds/${ID}/decision`, 'tok-seller', { approve: false })).statusCode).toBe(400);
  });

  it('a guest asking for an order without its link gets 404, never a hint that it exists', async () => {
    m.orders.get.mockResolvedValue({ id: ID, buyer_id: 'someone-else', checkout_id: ID });
    expect((await call('GET', `/orders/${ID}`)).statusCode).toBe(404);
    expect((await call('GET', `/orders/${ID}`, 'tok-user')).statusCode).toBe(404);
    expect((await call('GET', `/orders/${ID}?token=${'x'.repeat(40)}`)).statusCode).toBe(404);
    m.orders.get.mockResolvedValue(null);
    expect((await call('GET', `/orders/${ID}`)).statusCode).toBe(404);
  });
});
