import type { paystackFactory } from '../src/modules/payments/paystack.service.js';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';
import type { SellerProduct } from '../src/modules/products/types.js';
import { SETTING_FIELDS } from '../src/modules/settings/registry.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';

const ID = '11111111-1111-4111-8111-111111111111';
const CAT = '22222222-2222-4222-8222-222222222222';
const SK = `sk_test_${'a'.repeat(40)}`;

const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

const m = vi.hoisted(() => ({
  settingsRepo: { getAll: vi.fn(), update: vi.fn() },
  secrets: { has: vi.fn(), meta: vi.fn(), getCiphertext: vi.fn(), upsertMany: vi.fn() },
  products: { get: vi.fn(), getAny: vi.fn(), getBusinessGate: vi.fn() },
  admin: { listPending: vi.fn(), countPending: vi.fn(), businessOf: vi.fn(), decide: vi.fn() },
  payments: { insertPending: vi.fn(), setAuthorizationUrl: vi.fn(), findByReference: vi.fn(), findReusablePending: vi.fn(), markFailed: vi.fn(), settle: vi.fn() },
}));
vi.mock('../src/modules/verification/repository.js', () => ({ verificationRepository: { counts: async () => ({ pending: 5 }) } }));
vi.mock('../src/modules/roommates/repository.js', () => ({ roommatesRepository: { pendingCount: async () => 2 } }));
vi.mock('../src/modules/moderation/repository.js', () => ({ moderationRepository: { counts: async () => ({ openReports: 6, suspendedBusinesses: 1 }) } }));
vi.mock('../src/modules/escrow/repository.js', () => ({ escrowRepository: { adminCounts: async () => ({ disputed: 2, held: 4, refunds: 0, pendingLodges: 1 }), heldTotals: async () => ({ heldKobo: 900_000, disputedKobo: 100_000, heldCount: 4, disputedCount: 2, nextReleaseAt: null }) } }));
vi.mock('../src/modules/settings/repository.js', () => ({ settingsRepository: m.settingsRepo }));
vi.mock('../src/modules/payments/secrets.repository.js', () => ({ secretsRepository: m.secrets }));
vi.mock('../src/modules/payments/repository.js', () => ({ paymentsRepository: m.payments }));
vi.mock('../src/modules/products/repository.js', () => ({ productsRepository: m.products }));
vi.mock('../src/modules/products/admin.repository.js', () => ({ adminProductsRepository: m.admin }));
vi.mock('../src/modules/refunds/repository.js', () => ({ refundsRepository: { countEscalated: async () => 2 } }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

function product(over: Partial<SellerProduct> = {}): SellerProduct {
  return {
    id: ID, status: 'draft', title: 'Leather tote bag', description: 'Hand stitched leather tote.', priceKobo: 2_500_000, compareAtPriceKobo: null,
    priceRange: { minKobo: 2_500_000, maxKobo: 2_500_000 }, categoryId: CAT, subCategoryId: null, category: { id: CAT, name: 'Bags', slug: 'bags' }, subCategory: null,
    condition: 'new', tags: [], sku: null, trackQuantity: false, stockQuantity: null, lowStockThreshold: null, lowStock: false, fulfilmentNote: null, rejectionReason: null,
    uploadPaid: false, coverUrl: null, media: [], variationGroups: [], publishIssues: [], createdAt: '2026-12-04T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z', publishedAt: null, ...over,
  };
}

let app: FastifyInstance;
let factory: typeof paystackFactory;
let tx: { initialize: ReturnType<typeof vi.fn>; verify: ReturnType<typeof vi.fn>; checkKey: ReturnType<typeof vi.fn> };
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, remoteAddress: `10.2.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  const { buildApp } = await import('../src/app.js');
  ({ paystackFactory: factory } = await import('../src/modules/payments/paystack.service.js'));
  app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  vi.resetAllMocks();
  tx = { initialize: vi.fn(), verify: vi.fn(), checkKey: vi.fn() };
  factory.create = vi.fn(() => tx as never);
  m.settingsRepo.getAll.mockResolvedValue([]);
  m.settingsRepo.update.mockResolvedValue(undefined);
  m.secrets.has.mockResolvedValue(true);
  m.secrets.meta.mockResolvedValue([]);
  const { encryptSecret } = await import('../src/lib/crypto.js');
  m.secrets.getCiphertext.mockImplementation(async (name: string) => (name === 'paystack_secret_key' ? encryptSecret(SK, name, process.env.SECRET_ENCRYPTION_KEY!) : null));
  m.products.getBusinessGate.mockResolvedValue({ status: 'active', blockPublishing: false });
});

describe('settings http', () => {
  it('GET /settings/public is open, never cached, and shows only the publish flow settings', async () => {
    m.settingsRepo.getAll.mockResolvedValue([{ key: 'upload_payment_enabled', value: true }, { key: 'hold_period_days', value: 9 }]);
    const res = await call('GET', '/settings/public');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().settings).toEqual({ approvalRequiredProducts: false, approvalRequiredLodges: false, uploadPaymentEnabled: true, uploadPaymentAmountKobo: 50_000 });
  });

  it.each([['GET', '/admin/settings'], ['PATCH', '/admin/settings']] as const)('%s %s: guests 401, buyers and sellers 403', async (method, url) => {
    expect((await call(method, url)).statusCode).toBe(401);
    expect((await call(method, url, 'tok-user', { holdPeriodDays: 1 })).statusCode).toBe(403);
    expect((await call(method, url, 'tok-seller', { holdPeriodDays: 1 })).statusCode).toBe(403);
  });

  it('admin reads every setting, defaults filling gaps', async () => {
    const res = await call('GET', '/admin/settings', 'tok-admin');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().settings)).toHaveLength(SETTING_FIELDS.length);
    expect(res.json().settings.payoutFeePayer).toBe('seller');
  });

  it('PATCH writes only what changed, with a before and after for the audit row', async () => {
    m.settingsRepo.getAll.mockResolvedValue([{ key: 'hold_period_days', value: 3 }]);
    const res = await call('PATCH', '/admin/settings', 'tok-admin', { holdPeriodDays: 3, feePercentBps: 750, approvalRequiredProducts: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().settings).toMatchObject({ holdPeriodDays: 3, feePercentBps: 750, approvalRequiredProducts: true });
    const [patch, changes, actor] = m.settingsRepo.update.mock.calls[0]!;
    expect(patch).toEqual({ feePercentBps: 750, approvalRequiredProducts: true });
    expect(changes).toEqual({ feePercentBps: { from: 500, to: 750 }, approvalRequiredProducts: { from: false, to: true } });
    expect(actor).toEqual({ id: 'a1', email: 'a@x.com' });
  });

  it('a PATCH that changes nothing writes nothing', async () => {
    expect((await call('PATCH', '/admin/settings', 'tok-admin', { holdPeriodDays: 3 })).statusCode).toBe(200);
    expect(m.settingsRepo.update).not.toHaveBeenCalled();
  });

  it.each([['an out of range value', { holdPeriodDays: 500 }], ['an unknown setting', { shipping: 1 }], ['an empty body', {}], ['a string for a number', { feeFlatKobo: '10' }]])('rejects %s with 400', async (_n, body) => {
    expect((await call('PATCH', '/admin/settings', 'tok-admin', body)).statusCode).toBe(400);
    expect(m.settingsRepo.update).not.toHaveBeenCalled();
  });

  describe('the upload fee toggle', () => {
    it('needs saved Paystack keys', async () => {
      m.secrets.has.mockResolvedValue(false);
      const res = await call('PATCH', '/admin/settings', 'tok-admin', { uploadPaymentEnabled: true });
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('PAYSTACK_NOT_CONFIGURED');
      expect(m.settingsRepo.update).not.toHaveBeenCalled();
    });
    it('needs a sensible fee', async () => {
      const res = await call('PATCH', '/admin/settings', 'tok-admin', { uploadPaymentEnabled: true, uploadPaymentAmountKobo: 500 });
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('SETTINGS_INVALID');
    });
    it('turns on with keys and a fee, and the seller sees it on the next request', async () => {
      expect((await call('PATCH', '/admin/settings', 'tok-admin', { uploadPaymentEnabled: true, uploadPaymentAmountKobo: 100_000 })).statusCode).toBe(200);
      m.settingsRepo.getAll.mockResolvedValue([{ key: 'upload_payment_enabled', value: true }, { key: 'upload_payment_amount_kobo', value: 100_000 }]);
      expect((await call('GET', '/settings/public')).json().settings).toMatchObject({ uploadPaymentEnabled: true, uploadPaymentAmountKobo: 100_000 });
    });
    it('turning it off never needs keys', async () => {
      m.settingsRepo.getAll.mockResolvedValue([{ key: 'upload_payment_enabled', value: true }]);
      m.secrets.has.mockResolvedValue(false);
      expect((await call('PATCH', '/admin/settings', 'tok-admin', { uploadPaymentEnabled: false })).statusCode).toBe(200);
    });
  });
});

describe('approval queue http', () => {
  const item = { id: ID, title: 'Tote', coverUrl: null, priceKobo: 100, categoryName: 'Bags', submittedAt: '2026-12-04T00:00:00.000Z', business: { id: ID, storeName: 'Ada', username: 'ada', status: 'active', kind: 'merchant', logoUrl: null } };

  it.each([['GET', '/admin/approvals/products'], ['GET', `/admin/approvals/products/${ID}`], ['POST', `/admin/approvals/products/${ID}/approve`], ['POST', `/admin/approvals/products/${ID}/reject`], ['GET', '/admin/summary']] as const)('%s %s: guests 401, buyers and sellers 403', async (method, url) => {
    expect((await call(method, url)).statusCode).toBe(401);
    expect((await call(method, url, 'tok-user', { reason: 'no' })).statusCode).toBe(403);
    expect((await call(method, url, 'tok-seller', { reason: 'no' })).statusCode).toBe(403);
  });

  it('lists oldest first with the total and a cursor', async () => {
    m.admin.listPending.mockResolvedValue({ rows: [{ ...item, cursorValue: '2026-12-04 00:00:00+00' }], hasMore: true });
    m.admin.countPending.mockResolvedValue(7);
    const res = await call('GET', '/admin/approvals/products?limit=1&q=tote', 'tok-admin');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ total: 7, items: [{ id: ID, business: { username: 'ada' } }], nextCursor: expect.any(String) });
    expect(res.json().items[0]).not.toHaveProperty('cursorValue');
    expect(m.admin.listPending).toHaveBeenCalledWith(1, null, 'tote');
    m.admin.listPending.mockResolvedValue({ rows: [], hasMore: false });
    await call('GET', `/admin/approvals/products?cursor=${res.json().nextCursor}`, 'tok-admin');
    expect(m.admin.listPending.mock.calls.at(-1)![1]).toEqual({ v: '2026-12-04 00:00:00+00', id: ID });
    expect((await call('GET', '/admin/approvals/products?cursor=forged', 'tok-admin')).statusCode).toBe(400);
  });

  it('shows a product for review, 404 when it does not exist', async () => {
    m.products.getAny.mockResolvedValue(product({ status: 'pending_review' }));
    m.admin.businessOf.mockResolvedValue(item.business);
    expect((await call('GET', `/admin/approvals/products/${ID}`, 'tok-admin')).json()).toMatchObject({ product: { id: ID }, business: { storeName: 'Ada' } });
    m.products.getAny.mockResolvedValue(null);
    expect((await call('GET', `/admin/approvals/products/${ID}`, 'tok-admin')).statusCode).toBe(404);
  });

  it('approves and rejects as the admin, with the reason', async () => {
    m.admin.decide.mockResolvedValue({ ok: true, status: 'active', title: 'Tote', businessId: ID });
    const ok = await call('POST', `/admin/approvals/products/${ID}/approve`, 'tok-admin');
    expect(ok.json()).toEqual({ id: ID, status: 'active' });
    expect(m.admin.decide).toHaveBeenLastCalledWith(ID, { kind: 'approve' }, { id: 'a1', email: 'a@x.com' });

    m.admin.decide.mockResolvedValue({ ok: true, status: 'rejected', title: 'Tote', businessId: ID });
    const no = await call('POST', `/admin/approvals/products/${ID}/reject`, 'tok-admin', { reason: '  Photos are blurry  ' });
    expect(no.json().status).toBe('rejected');
    expect(m.admin.decide).toHaveBeenLastCalledWith(ID, { kind: 'reject', reason: 'Photos are blurry' }, { id: 'a1', email: 'a@x.com' });
  });

  it('a rejection needs a real reason', async () => {
    for (const body of [{}, { reason: '' }, { reason: 'no' }, { reason: 'x'.repeat(501) }]) expect((await call('POST', `/admin/approvals/products/${ID}/reject`, 'tok-admin', body)).statusCode).toBe(400);
    expect(m.admin.decide).not.toHaveBeenCalled();
  });

  it('a product someone else already decided is 409, a missing one 404', async () => {
    m.admin.decide.mockResolvedValue({ ok: false });
    m.products.getAny.mockResolvedValue(product({ status: 'active' }));
    expect((await call('POST', `/admin/approvals/products/${ID}/approve`, 'tok-admin')).statusCode).toBe(409);
    m.products.getAny.mockResolvedValue(null);
    expect((await call('POST', `/admin/approvals/products/${ID}/approve`, 'tok-admin')).statusCode).toBe(404);
  });

  it('summary: waiting count, Paystack state, settings', async () => {
    m.admin.countPending.mockResolvedValue(3);
    m.secrets.meta.mockResolvedValue([{ name: 'paystack_secret_key', hint: 'sk_test_••••••••aaaa', updatedAt: new Date() }]);
    expect((await call('GET', '/admin/summary', 'tok-admin')).json()).toMatchObject({ pendingProducts: 3, escalatedRefunds: 2, pendingLodges: 1, openDisputes: 2, heldEscrows: 4, escrowHeldKobo: 900_000, escrowDisputedKobo: 100_000, pendingVerifications: 5, pendingRoommates: 2, openReports: 6, suspendedBusinesses: 1, paystack: { configured: true, mode: 'test' }, settings: { holdPeriodDays: 3 } });
  });
});

describe('upload payment http', () => {
  function on(): void { m.settingsRepo.getAll.mockResolvedValue([{ key: "upload_payment_enabled", value: true }, { key: "upload_payment_amount_kobo", value: 75_000 }]);
  }
  const start = (token = 'tok-seller') => call('POST', `/seller/products/${ID}/upload-payment`, token);
  const verify = (reference = 'upl_abcdef123456') => call('POST', `/seller/products/${ID}/upload-payment/verify`, 'tok-seller', { reference });
  const pending = { id: 'p1', reference: 'upl_abcdef123456', purpose: 'upload_fee', status: 'pending', amountKobo: 75_000, email: 's@x.com', businessId: 'b1', productId: ID, authorizationUrl: 'https://checkout.paystack.com/abc' };

  it.each([['/upload-payment'], ['/upload-payment/verify']])('%s: guests 401, buyers and admins 403', async (path) => {
    for (const [tok, code] of [[undefined, 401], ['tok-user', 403], ['tok-admin', 403]] as const) {
      expect((await call('POST', `/seller/products/${ID}${path}`, tok, { reference: 'upl_abcdef123456' })).statusCode).toBe(code);
    }
  });

  it('starts a checkout: pending row first, then Paystack, amount in kobo, callback back to the edit page', async () => {
    on();
    m.products.get.mockResolvedValue(product());
    m.payments.findReusablePending.mockResolvedValue(null);
    m.payments.insertPending.mockResolvedValue({ ...pending, authorizationUrl: null });
    tx.initialize.mockResolvedValue({ authorizationUrl: 'https://checkout.paystack.com/abc', accessCode: 'ac', reference: pending.reference });
    const res = await start();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ reference: pending.reference, authorizationUrl: 'https://checkout.paystack.com/abc', amountKobo: 75_000 });
    expect(m.payments.insertPending).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 75_000, email: 's@x.com', businessId: 'b1', productId: ID, reference: expect.stringMatching(/^upl_[a-f0-9]{32}$/) }));
    expect(tx.initialize).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 75_000, callbackUrl: `http://localhost:3000/dashboard/products/${ID}/edit` }));
    expect(m.payments.setAuthorizationUrl).toHaveBeenCalledWith('p1', 'https://checkout.paystack.com/abc');
  });

  it('reuses an open checkout instead of opening a second payment', async () => {
    on();
    m.products.get.mockResolvedValue(product());
    m.payments.findReusablePending.mockResolvedValue(pending);
    expect((await start()).json().reference).toBe(pending.reference);
    expect(tx.initialize).not.toHaveBeenCalled();
    expect(m.payments.insertPending).not.toHaveBeenCalled();
  });

  it('a Paystack failure marks the payment failed and answers 502', async () => {
    on();
    m.products.get.mockResolvedValue(product());
    m.payments.findReusablePending.mockResolvedValue(null);
    m.payments.insertPending.mockResolvedValue({ ...pending, authorizationUrl: null });
    tx.initialize.mockRejectedValue(new Error('boom'));
    expect((await start()).statusCode).toBe(502);
    expect(m.payments.markFailed).toHaveBeenCalledWith(pending.reference, 'initialize_failed');
  });

  const cases: [string, () => void, SellerProduct, number][] = [
    ['the fee is off', () => undefined, product(), 409],
    ['the product is already paid', on, product({ uploadPaid: true }), 409],
    ['the product is live', on, product({ status: 'active' }), 409],
    ['the product is not finished', on, product({ publishIssues: [{ field: 'media', message: 'Add at least one photo' }] }), 422],
  ];
  it.each(cases)('does not charge when %s', async (_n, setup, p, code) => {
    setup();
    m.products.get.mockResolvedValue(p);
    expect((await start()).statusCode).toBe(code);
    expect(m.payments.insertPending).not.toHaveBeenCalled();
  });

  it('a store still waiting for approval never pays', async () => {
    on();
    m.products.get.mockResolvedValue(product());
    m.products.getBusinessGate.mockResolvedValue({ status: 'pending', blockPublishing: false });
    expect((await start()).statusCode).toBe(403);
  });

  it('answers 503 when no Paystack key is saved', async () => {
    on();
    m.products.get.mockResolvedValue(product());
    m.payments.findReusablePending.mockResolvedValue(null);
    m.secrets.getCiphertext.mockResolvedValue(null);
    expect((await start()).json().error.code).toBe('PAYSTACK_NOT_CONFIGURED');
  });

  describe('verify', () => {
    const paystackSays = (status: string, amount = 75_000, currency = 'NGN'): void => { tx.verify.mockResolvedValue({ status, reference: pending.reference, amountKobo: amount, currency, gatewayResponse: null }); };

    it('settles a successful payment for exactly the stored amount', async () => {
      m.payments.findByReference.mockResolvedValue(pending);
      paystackSays('success');
      expect((await verify()).json()).toEqual({ status: 'paid', amountKobo: 75_000, reference: pending.reference });
      expect(m.payments.settle).toHaveBeenCalledWith(pending.reference, 'success');
    });
    it('never credits a different amount or currency', async () => {
      m.payments.findByReference.mockResolvedValue(pending);
      paystackSays('success', 5_000);
      expect((await verify()).json().status).toBe('failed');
      paystackSays('success', 75_000, 'USD');
      expect((await verify()).json().status).toBe('failed');
      expect(m.payments.settle).not.toHaveBeenCalled();
      expect(m.payments.markFailed).toHaveBeenCalledWith(pending.reference, 'amount_mismatch');
    });
    it('already paid answers paid without asking Paystack again', async () => {
      m.payments.findByReference.mockResolvedValue({ ...pending, status: 'paid' });
      expect((await verify()).json().status).toBe('paid');
      expect(tx.verify).not.toHaveBeenCalled();
    });
    it.each([['abandoned', 'pending'], ['ongoing', 'pending'], ['failed', 'failed'], ['reversed', 'failed']])('Paystack %s is %s', async (gateway, ours) => {
      m.payments.findByReference.mockResolvedValue(pending);
      paystackSays(gateway);
      expect((await verify()).json().status).toBe(ours);
      expect(m.payments.settle).not.toHaveBeenCalled();
    });
    it('Paystack not knowing the reference yet is "pending", not an error', async () => {
      const { PaystackError } = await import('../src/providers/paystack/index.js');
      m.payments.findByReference.mockResolvedValue(pending);
      tx.verify.mockRejectedValue(new PaystackError(404, 'Transaction reference not found'));
      expect((await verify()).json().status).toBe('pending');
    });
    it("cannot settle someone else's payment or one for another product", async () => {
      m.payments.findByReference.mockResolvedValue({ ...pending, businessId: 'other' });
      expect((await verify()).statusCode).toBe(404);
      m.payments.findByReference.mockResolvedValue({ ...pending, productId: CAT });
      expect((await verify()).statusCode).toBe(404);
      m.payments.findByReference.mockResolvedValue(null);
      expect((await verify()).statusCode).toBe(404);
      expect(tx.verify).not.toHaveBeenCalled();
    });
    it('rejects a malformed reference', async () => {
      expect((await call('POST', `/seller/products/${ID}/upload-payment/verify`, 'tok-seller', { reference: '../etc' })).statusCode).toBe(400);
    });
  });
});
