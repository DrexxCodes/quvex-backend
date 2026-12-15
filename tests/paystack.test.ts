import type { paystackFactory } from '../src/modules/payments/paystack.service.js';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';

const SK_TEST = `sk_test_${'a'.repeat(40)}`;
const SK_LIVE = `sk_live_${'b'.repeat(40)}`;
const PK_TEST = `pk_test_${'c'.repeat(40)}`;
const PK_LIVE = `pk_live_${'d'.repeat(40)}`;

const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

const secrets = vi.hoisted(() => ({ has: vi.fn(), meta: vi.fn(), getCiphertext: vi.fn(), upsertMany: vi.fn() }));
vi.mock('../src/modules/payments/secrets.repository.js', () => ({ secretsRepository: secrets }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

describe('paystack provider', () => {
  const fakeFetch = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it('checkKey: 200 valid, 401 invalid, anything else unreachable, network error unreachable', async () => {
    const { paystack } = await import('../src/providers/paystack/index.js');
    expect(await paystack({ secretKey: SK_TEST, fetch: fakeFetch(200, { status: true, message: 'ok', data: [] }) }).checkKey()).toEqual({ result: 'valid' });
    expect(await paystack({ secretKey: SK_TEST, fetch: fakeFetch(401, { status: false, message: 'Invalid key' }) }).checkKey()).toEqual({ result: 'invalid', message: 'Invalid key' });
    expect((await paystack({ secretKey: SK_TEST, fetch: fakeFetch(503, { status: false, message: 'down' }) }).checkKey()).result).toBe('unreachable');
    expect((await paystack({ secretKey: SK_TEST, fetch: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch }).checkKey()).result).toBe('unreachable');
  });

  it('sends the key as a bearer token to the right URL, amounts in kobo', async () => {
    const { paystack } = await import('../src/providers/paystack/index.js');
    const f = fakeFetch(200, { status: true, message: 'ok', data: { authorization_url: 'https://checkout.paystack.com/x', access_code: 'ac', reference: 'r1' } });
    const out = await paystack({ secretKey: SK_TEST, fetch: f }).initialize({ email: 'a@b.com', amountKobo: 50_000, reference: 'upl_12345678', callbackUrl: 'https://app/x' });
    expect(out.authorizationUrl).toBe('https://checkout.paystack.com/x');
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.paystack.co/transaction/initialize');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SK_TEST}`);
    expect(JSON.parse(init.body as string)).toMatchObject({ amount: 50_000, currency: 'NGN', reference: 'upl_12345678' });
  });

  it('verify maps the response, and a Paystack error carries its status', async () => {
    const { paystack, PaystackError } = await import('../src/providers/paystack/index.js');
    const ok = await paystack({ secretKey: SK_TEST, fetch: fakeFetch(200, { status: true, message: 'ok', data: { status: 'success', reference: 'r', amount: 50_000, currency: 'NGN', gateway_response: 'Successful' } }) }).verify('r');
    expect(ok).toMatchObject({ status: 'success', amountKobo: 50_000, currency: 'NGN' });
    await expect(paystack({ secretKey: SK_TEST, fetch: fakeFetch(404, { status: false, message: 'Transaction reference not found' }) }).verify('r')).rejects.toMatchObject({ status: 404 });
    expect(new PaystackError(400, 'x')).toBeInstanceOf(Error);
  });
});

describe('admin paystack http', () => {
  let app: FastifyInstance;
  let factory: typeof paystackFactory;
  let checkKey: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js');
    ({ paystackFactory: factory } = await import('../src/modules/payments/paystack.service.js'));
    app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.resetAllMocks();
    checkKey = vi.fn().mockResolvedValue({ result: 'valid' });
    factory.create = vi.fn(() => ({ checkKey, initialize: vi.fn(), verify: vi.fn() }) as never);
    secrets.meta.mockResolvedValue([]);
    secrets.getCiphertext.mockResolvedValue(null);
    secrets.upsertMany.mockResolvedValue(undefined);
  });

  let ip = 0; // a fresh client address per call, so the per-route rate limits never interfere with the assertions
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, token?: string, payload?: unknown) =>
    app.inject({ method, url, remoteAddress: `10.1.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

  it.each([['GET', '/admin/paystack'], ['POST', '/admin/paystack/test'], ['PUT', '/admin/paystack/keys']] as const)('%s %s: guests 401, buyers and sellers 403', async (method, url) => {
    expect((await call(method, url)).statusCode).toBe(401);
    expect((await call(method, url, 'tok-user', {})).statusCode).toBe(403);
    expect((await call(method, url, 'tok-seller', {})).statusCode).toBe(403);
  });

  describe('Test Connection', () => {
    it('valid key: says valid and which mode, without saving anything', async () => {
      const res = await call('POST', '/admin/paystack/test', 'tok-admin', { secretKey: SK_TEST });
      expect(res.json()).toMatchObject({ result: 'valid', mode: 'test', publicKeyMatches: null });
      expect(factory.create).toHaveBeenCalledWith(SK_TEST);
      expect(secrets.upsertMany).not.toHaveBeenCalled();
    });
    it('reports live mode for a live key', async () => {
      expect((await call('POST', '/admin/paystack/test', 'tok-admin', { secretKey: SK_LIVE })).json()).toMatchObject({ result: 'valid', mode: 'live' });
    });
    it('invalid key: Paystack said no', async () => {
      checkKey.mockResolvedValue({ result: 'invalid', message: 'Invalid key' });
      expect((await call('POST', '/admin/paystack/test', 'tok-admin', { secretKey: SK_TEST })).json()).toMatchObject({ result: 'invalid', message: 'Invalid key' });
    });
    it('malformed key is invalid and never reaches Paystack', async () => {
      const res = await call('POST', '/admin/paystack/test', 'tok-admin', { secretKey: 'hello world' });
      expect(res.statusCode).toBe(200);
      expect(res.json().result).toBe('invalid');
      expect(factory.create).not.toHaveBeenCalled();
    });
    it('unreachable Paystack is its own result, not "invalid"', async () => {
      checkKey.mockResolvedValue({ result: 'unreachable', message: 'Could not reach Paystack' });
      expect((await call('POST', '/admin/paystack/test', 'tok-admin', { secretKey: SK_TEST })).json().result).toBe('unreachable');
    });
    it('flags a test secret key paired with a live public key', async () => {
      const res = await call('POST', '/admin/paystack/test', 'tok-admin', { secretKey: SK_TEST, publicKey: PK_LIVE });
      expect(res.json()).toMatchObject({ result: 'invalid', publicKeyMatches: false });
    });
    it('with no body and nothing saved: not_configured', async () => {
      expect((await call('POST', '/admin/paystack/test', 'tok-admin', {})).json().result).toBe('not_configured');
    });
    it('with no body, tests the saved key (decrypted server side)', async () => {
      const { encryptSecret } = await import('../src/lib/crypto.js');
      secrets.getCiphertext.mockImplementation(async (name: string) => (name === 'paystack_secret_key' ? encryptSecret(SK_LIVE, name, process.env.SECRET_ENCRYPTION_KEY!) : null));
      const res = await call('POST', '/admin/paystack/test', 'tok-admin', {});
      expect(res.json()).toMatchObject({ result: 'valid', mode: 'live' });
      expect(factory.create).toHaveBeenCalledWith(SK_LIVE);
    });
  });

  describe('saving keys', () => {
    it('verifies, encrypts and stores, and never answers with the key', async () => {
      const res = await call('PUT', '/admin/paystack/keys', 'tok-admin', { secretKey: SK_TEST, publicKey: PK_TEST, webhookSecret: 'whsec_12345678' });
      expect(res.statusCode).toBe(200);
      expect(checkKey).toHaveBeenCalledTimes(1);
      const [entries, actor, audit] = secrets.upsertMany.mock.calls[0]!;
      expect(entries.map((e: { name: string }) => e.name)).toEqual(['paystack_public_key', 'paystack_secret_key', 'paystack_webhook_secret']);
      for (const e of entries) {
        expect(e.ciphertext.startsWith('v1.')).toBe(true);
        expect(e.ciphertext).not.toContain('aaaaaaaa');
        expect(e.hint).toMatch(/••••••••/);
      }
      expect(entries[1].hint).toBe(`sk_test_••••••••${SK_TEST.slice(-4)}`);
      expect(actor).toEqual({ id: 'a1', email: 'a@x.com' });
      expect(JSON.stringify(audit)).not.toContain(SK_TEST); // the audit trail has names and mode only
      expect(audit).toEqual({ updated: ['paystack_public_key', 'paystack_secret_key', 'paystack_webhook_secret'], mode: 'test' });
      expect(res.body).not.toContain(SK_TEST);
    });

    it('rejects a key Paystack refuses (422) and stores nothing', async () => {
      checkKey.mockResolvedValue({ result: 'invalid', message: 'Invalid key' });
      const res = await call('PUT', '/admin/paystack/keys', 'tok-admin', { secretKey: SK_TEST });
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('PAYSTACK_KEY_INVALID');
      expect(secrets.upsertMany).not.toHaveBeenCalled();
    });
    it('stores nothing when Paystack cannot be reached (503)', async () => {
      checkKey.mockResolvedValue({ result: 'unreachable', message: 'Could not reach Paystack' });
      const res = await call('PUT', '/admin/paystack/keys', 'tok-admin', { secretKey: SK_TEST });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('PAYSTACK_UNREACHABLE');
      expect(secrets.upsertMany).not.toHaveBeenCalled();
    });
    it.each([
      ['a malformed secret key', { secretKey: 'nope' }],
      ['a public key in the secret slot', { secretKey: PK_TEST }],
      ['a short webhook secret', { webhookSecret: 'abc' }],
      ['an unknown field', { secret: SK_TEST }],
      ['an empty body', {}],
    ])('rejects %s with 400 before touching Paystack', async (_n, body) => {
      const res = await call('PUT', '/admin/paystack/keys', 'tok-admin', body);
      expect(res.statusCode).toBe(400);
      expect(checkKey).not.toHaveBeenCalled();
      expect(secrets.upsertMany).not.toHaveBeenCalled();
    });
    it('refuses a mismatched pair in one request, and against the key already saved', async () => {
      expect((await call('PUT', '/admin/paystack/keys', 'tok-admin', { secretKey: SK_TEST, publicKey: PK_LIVE })).json().error.code).toBe('PAYSTACK_MODE_MISMATCH');
      secrets.meta.mockResolvedValue([{ name: 'paystack_public_key', hint: 'pk_live_••••••••dddd', updatedAt: new Date() }]);
      expect((await call('PUT', '/admin/paystack/keys', 'tok-admin', { secretKey: SK_TEST })).statusCode).toBe(422);
      expect(secrets.upsertMany).not.toHaveBeenCalled();
    });
    it('saving only a public key does not call Paystack', async () => {
      expect((await call('PUT', '/admin/paystack/keys', 'tok-admin', { publicKey: PK_TEST })).statusCode).toBe(200);
      expect(checkKey).not.toHaveBeenCalled();
    });
  });

  it('status shows masked hints and the mode, nothing else', async () => {
    secrets.meta.mockResolvedValue([{ name: 'paystack_secret_key', hint: 'sk_live_••••••••1234', updatedAt: new Date('2026-12-04T00:00:00Z') }]);
    const res = await call('GET', '/admin/paystack', 'tok-admin');
    expect(res.json()).toMatchObject({ configured: true, mode: 'live', secretKey: { set: true, hint: 'sk_live_••••••••1234' }, publicKey: { set: false, hint: null }, webhookSecret: { set: false } });
    expect(secrets.getCiphertext).not.toHaveBeenCalled();
  });
});

describe('saving without an encryption key', () => {
  it('answers 503 instead of storing in the clear', async () => {
    const saved = process.env.SECRET_ENCRYPTION_KEY;
    vi.resetModules();
    // Blank, not deleted: the config loads .env.local on import and fills any variable that is missing (a blank one is left alone and read as unset).
    process.env.SECRET_ENCRYPTION_KEY = '';
    const { buildApp } = await import('../src/app.js');
    const app = await buildApp({ authResolver: { resolve: async (t) => contexts[t] ?? null } });
    const res = await app.inject({ method: 'PUT', url: '/admin/paystack/keys', headers: { authorization: 'Bearer tok-admin' }, payload: { publicKey: PK_TEST } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('SECRETS_NOT_CONFIGURED');
    await app.close();
    process.env.SECRET_ENCRYPTION_KEY = saved;
  });
});
