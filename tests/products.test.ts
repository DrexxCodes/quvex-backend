import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';
import type { ProductStatus, SellerProduct } from '../src/modules/products/types.js';

process.env.LOG_LEVEL = 'silent';
process.env.SUPABASE_URL = 'https://proj.supabase.co';

const ID = '11111111-1111-4111-8111-111111111111';
const CAT = '22222222-2222-4222-8222-222222222222';
const SELLER = 's1';
const own = (file: string) => `https://proj.supabase.co/storage/v1/object/public/product-media/${SELLER}/${file}`;

const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: SELLER, email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

const repo = vi.hoisted(() => ({
  get: vi.fn(),
  getBusinessGate: vi.fn(),
  categoryUsable: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  setStatus: vi.fn(),
  remove: vi.fn(),
  unreferencedUrls: vi.fn(),
  list: vi.fn(),
  counts: vi.fn(),
}));
const settingRows = vi.hoisted(() => ({ rows: [] as Array<{ key: string; value: unknown }> }));
const storage = vi.hoisted(() => ({ removeProductMedia: vi.fn() }));

vi.mock('../src/modules/products/repository.js', () => ({ productsRepository: repo }));
vi.mock('../src/providers/supabase/storage.js', () => storage);
vi.mock('../src/modules/settings/repository.js', () => ({ settingsRepository: { getAll: async () => settingRows.rows } }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

function product(over: Partial<SellerProduct> = {}): SellerProduct {
  return {
    id: ID,
    status: 'draft',
    title: 'Leather tote bag',
    description: 'Hand stitched leather tote, fits a laptop.',
    priceKobo: 25_000_00,
    compareAtPriceKobo: null,
    priceRange: { minKobo: 25_000_00, maxKobo: 25_000_00 },
    categoryId: CAT,
    subCategoryId: null,
    category: { id: CAT, name: 'Bags', slug: 'bags' },
    subCategory: null,
    condition: 'new',
    tags: [],
    sku: null,
    trackQuantity: false,
    stockQuantity: null,
    lowStockThreshold: null,
    lowStock: false,
    fulfilmentNote: null,
    rejectionReason: null,
    uploadPaid: false,
    coverUrl: own('a.webp'),
    media: [{ id: CAT, kind: 'image', url: own('a.webp'), sortOrder: 0 }],
    variationGroups: [],
    publishIssues: [],
    createdAt: '2026-12-03T05:00:00.000Z',
    updatedAt: '2026-12-03T05:00:00.000Z',
    publishedAt: null,
    ...over,
  };
}

describe('seller products http', () => {
  let app: FastifyInstance;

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
    settingRows.rows = [];
    repo.categoryUsable.mockResolvedValue(true);
    repo.getBusinessGate.mockResolvedValue({ status: 'active', blockPublishing: false });
    repo.unreferencedUrls.mockImplementation(async (urls: string[]) => urls);
    repo.counts.mockResolvedValue({ all: 0, draft: 0, pending_review: 0, active: 0, rejected: 0, paused: 0, sold_out: 0, archived: 0, lowStock: 0 });
  });

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, token?: string, payload?: unknown) =>
    app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

  describe('who may call', () => {
    const routes: Array<['GET' | 'POST' | 'PUT' | 'DELETE', string]> = [
      ['GET', '/seller/products'],
      ['POST', '/seller/products'],
      ['GET', `/seller/products/${ID}`],
      ['PUT', `/seller/products/${ID}`],
      ['DELETE', `/seller/products/${ID}`],
      ['POST', `/seller/products/${ID}/status`],
      ['POST', `/seller/products/${ID}/duplicate`],
    ];

    it.each(routes)('%s %s: guests get 401, buyers and admins get 403', async (method, url) => {
      expect((await call(method, url)).statusCode).toBe(401);
      expect((await call(method, url, 'tok-user', {})).statusCode).toBe(403);
      expect((await call(method, url, 'tok-admin', {})).statusCode).toBe(403);
    });

    it('answers 401 before it looks at a bad body', async () => {
      expect((await call('POST', '/seller/products', undefined, { priceKobo: -5 })).statusCode).toBe(401);
    });
  });

  describe('saving', () => {
    it('creates an empty draft from {}, with defaults and the placeholder title', async () => {
      repo.create.mockResolvedValue({ ok: true, product: product({ title: 'Untitled draft' }), orphans: [] });
      const res = await call('POST', '/seller/products', 'tok-seller', {});
      expect(res.statusCode).toBe(201);
      const [ctx, input, title] = repo.create.mock.calls[0]!;
      expect(ctx).toEqual({ userId: SELLER, businessId: 'b1' });
      expect(title).toBe('Untitled draft');
      expect(input).toMatchObject({ condition: 'new', trackQuantity: false, media: [], variationGroups: [], categoryId: null, priceKobo: null, tags: [] });
    });

    it('cleans tags, trims text and keeps short draft titles as the placeholder', async () => {
      repo.create.mockResolvedValue({ ok: true, product: product(), orphans: [] });
      await call('POST', '/seller/products', 'tok-seller', { title: ' ab ', sku: '  ', tags: [' Leather ', 'leather', 'BAG'], description: '  Nice  ' });
      const [, input, title] = repo.create.mock.calls[0]!;
      expect(title).toBe('Untitled draft');
      expect(input).toMatchObject({ sku: null, tags: ['leather', 'bag'], description: 'Nice' });
    });

    it('checks the category before saving', async () => {
      repo.categoryUsable.mockResolvedValue(false);
      const res = await call('POST', '/seller/products', 'tok-seller', { categoryId: CAT });
      expect(res.statusCode).toBe(400);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it.each([
      ['a negative price', { priceKobo: -1 }],
      ['a fractional price', { priceKobo: 10.5 }],
      ['a price over the cap', { priceKobo: 100_000_000_001 }],
      ['a compare-at price that is not higher', { priceKobo: 5000, compareAtPriceKobo: 5000 }],
      ['a sub category without a category', { subCategoryId: CAT }],
      ['negative stock', { trackQuantity: true, stockQuantity: -1 }],
      ['too many tags', { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
      ['an unknown condition', { condition: 'antique' }],
      ['two variations with the same name', { variationGroups: [{ name: 'Size', values: [{ label: 'S' }] }, { name: 'size', values: [{ label: 'M' }] }] }],
      ['a repeated value in one variation', { variationGroups: [{ name: 'Size', values: [{ label: 'S' }, { label: 's' }] }] }],
      ['a variation with no values', { variationGroups: [{ name: 'Size', values: [] }] }],
      ['a negative price adjustment', { variationGroups: [{ name: 'Size', values: [{ label: 'S', priceAdjustmentKobo: -100 }] }] }],
      ['more than 10 variations', { variationGroups: Array.from({ length: 11 }, (_, i) => ({ name: `g${i}`, values: [{ label: 'x' }] })) }],
      ['two videos', { media: [{ kind: 'video', url: own('1.mp4') }, { kind: 'video', url: own('2.mp4') }] }],
      ['the same file twice', { media: [{ url: own('1.webp') }, { url: own('1.webp') }] }],
      ['nine photos', { media: Array.from({ length: 9 }, (_, i) => ({ url: own(`${i}.webp`) })) }],
    ])('rejects %s with 400', async (_name, body) => {
      const res = await call('POST', '/seller/products', 'tok-seller', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('accepts 8 photos and a video', async () => {
      repo.create.mockResolvedValue({ ok: true, product: product(), orphans: [] });
      const media = [...Array.from({ length: 8 }, (_, i) => ({ url: own(`${i}.webp`) })), { kind: 'video', url: own('v.mp4') }];
      expect((await call('POST', '/seller/products', 'tok-seller', { media })).statusCode).toBe(201);
    });

    it('only accepts media from the seller\'s own folder', async () => {
      const foreign = 'https://proj.supabase.co/storage/v1/object/public/product-media/someone-else/a.webp';
      for (const url of [foreign, 'https://evil.example/a.webp', own('../x.webp')]) {
        const res = await call('POST', '/seller/products', 'tok-seller', { media: [{ url }] });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.message).toMatch(/uploaded through Quvex/);
      }
      const viaVariation = await call('POST', '/seller/products', 'tok-seller', { variationGroups: [{ name: 'Colour', values: [{ label: 'Red', imageUrl: foreign }] }] });
      expect(viaVariation.statusCode).toBe(400);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('answers 404 for a product that is not theirs', async () => {
      repo.update.mockResolvedValue({ ok: false, reason: 'not_found' });
      expect((await call('PUT', `/seller/products/${ID}`, 'tok-seller', {})).statusCode).toBe(404);
      repo.get.mockResolvedValue(null);
      expect((await call('GET', `/seller/products/${ID}`, 'tok-seller')).statusCode).toBe(404);
      expect((await call('POST', `/seller/products/${ID}/status`, 'tok-seller', { action: 'pause' })).statusCode).toBe(404);
      expect((await call('DELETE', `/seller/products/${ID}`, 'tok-seller')).statusCode).toBe(404);
    });

    it('a live product must stay complete (422 lists what is missing), a draft may be incomplete', async () => {
      for (const status of ['active', 'paused', 'sold_out', 'pending_review'] as ProductStatus[]) {
        repo.update.mockImplementationOnce(async (_c, _id, _i, _t, validate: (p: SellerProduct) => Promise<void>) => {
          await validate(product({ status }));
          return { ok: true, product: product({ status }), orphans: [] };
        });
        const res = await call('PUT', `/seller/products/${ID}`, 'tok-seller', { title: 'Leather tote bag' });
        expect(res.statusCode).toBe(422);
        expect(res.json().error.code).toBe('PUBLISH_INCOMPLETE');
        expect(res.json().error.details.map((d: { field: string }) => d.field)).toEqual(expect.arrayContaining(['description', 'category', 'price', 'media']));
      }

      repo.update.mockImplementationOnce(async (_c, _id, _i, _t, validate: (p: SellerProduct) => Promise<void>) => {
        await validate(product({ status: 'draft' }));
        return { ok: true, product: product(), orphans: [] };
      });
      expect((await call('PUT', `/seller/products/${ID}`, 'tok-seller', { title: 'x' })).statusCode).toBe(200);
    });

    it('refuses edits to an archived product', async () => {
      repo.update.mockImplementationOnce(async (_c, _id, _i, _t, validate: (p: SellerProduct) => Promise<void>) => {
        await validate(product({ status: 'archived' }));
        return { ok: true, product: product(), orphans: [] };
      });
      const res = await call('PUT', `/seller/products/${ID}`, 'tok-seller', {});
      expect(res.statusCode).toBe(409);
    });

    it('deletes stored files nothing else uses after a save that dropped them', async () => {
      const gone = own('old.webp');
      repo.update.mockResolvedValue({ ok: true, product: product(), orphans: [gone] });
      repo.unreferencedUrls.mockResolvedValue([gone]);
      expect((await call('PUT', `/seller/products/${ID}`, 'tok-seller', {})).statusCode).toBe(200);
      await vi.waitFor(() => expect(storage.removeProductMedia).toHaveBeenCalledWith([`${SELLER}/old.webp`]));
    });

    it('a failing storage delete never fails the save', async () => {
      repo.update.mockResolvedValue({ ok: true, product: product(), orphans: [own('old.webp')] });
      storage.removeProductMedia.mockRejectedValue(new Error('storage down'));
      expect((await call('PUT', `/seller/products/${ID}`, 'tok-seller', {})).statusCode).toBe(200);
    });
  });

  describe('status actions', () => {
    const act = (action: string) => call('POST', `/seller/products/${ID}/status`, 'tok-seller', { action });

    it('publishes a complete draft', async () => {
      repo.get.mockResolvedValue(product({ status: 'draft' }));
      repo.setStatus.mockResolvedValue(true);
      const res = await act('publish');
      expect(res.statusCode).toBe(200);
      expect(repo.setStatus).toHaveBeenCalledWith('b1', ID, 'draft', 'active');
    });

    it('publishes a tracked product with no stock as sold out', async () => {
      repo.get.mockResolvedValue(product({ status: 'draft', trackQuantity: true, stockQuantity: 0 }));
      repo.setStatus.mockResolvedValue(true);
      await act('publish');
      expect(repo.setStatus).toHaveBeenCalledWith('b1', ID, 'draft', 'sold_out');
    });

    it('lists what is missing when the product is not ready (422)', async () => {
      repo.get.mockResolvedValue(product({ publishIssues: [{ field: 'media', message: 'Add at least one photo' }] }));
      const res = await act('publish');
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('PUBLISH_INCOMPLETE');
      expect(res.json().error.details).toEqual([{ field: 'media', message: 'Add at least one photo' }]);
      expect(repo.setStatus).not.toHaveBeenCalled();
    });

    it('a pending store cannot publish but can still pause, archive and restore', async () => {
      repo.getBusinessGate.mockResolvedValue({ status: 'pending', blockPublishing: false });
      repo.get.mockResolvedValue(product({ status: 'draft' }));
      const res = await act('publish');
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PUBLISH_BLOCKED');
      expect(res.json().error.message).toMatch(/awaiting approval/);

      repo.setStatus.mockResolvedValue(true);
      repo.get.mockResolvedValue(product({ status: 'active' }));
      expect((await act('pause')).statusCode).toBe(200);
      expect((await act('archive')).statusCode).toBe(200);
    });

    it('a suspended store is blocked from publishing only when the admin switched it on', async () => {
      repo.get.mockResolvedValue(product({ status: 'draft' }));
      repo.setStatus.mockResolvedValue(true);
      repo.getBusinessGate.mockResolvedValue({ status: 'suspended', blockPublishing: false });
      expect((await act('publish')).statusCode).toBe(200);
      repo.getBusinessGate.mockResolvedValue({ status: 'suspended', blockPublishing: true });
      const res = await act('publish');
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PUBLISH_BLOCKED');
    });

    it.each<[string, ProductStatus, ProductStatus]>([
      ['publish', 'draft', 'active'],
      ['publish', 'rejected', 'active'],
      ['publish', 'paused', 'active'],
      ['pause', 'active', 'paused'],
      ['pause', 'sold_out', 'paused'],
      ['mark_sold', 'active', 'sold_out'],
      ['archive', 'draft', 'archived'],
      ['archive', 'active', 'archived'],
      ['archive', 'paused', 'archived'],
      ['restore', 'archived', 'draft'],
    ])('%s moves %s to %s', async (action, from, to) => {
      repo.get.mockResolvedValue(product({ status: from }));
      repo.setStatus.mockResolvedValue(true);
      expect((await act(action)).statusCode).toBe(200);
      expect(repo.setStatus).toHaveBeenCalledWith('b1', ID, from, to);
    });

    it.each<[string, ProductStatus]>([
      ['publish', 'active'],
      ['publish', 'archived'],
      ['publish', 'sold_out'],
      ['publish', 'pending_review'],
      ['pause', 'draft'],
      ['pause', 'paused'],
      ['mark_sold', 'sold_out'],
      ['mark_sold', 'draft'],
      ['archive', 'archived'],
      ['restore', 'active'],
    ])('%s is refused for a %s product (409)', async (action, from) => {
      repo.get.mockResolvedValue(product({ status: from }));
      expect((await act(action)).statusCode).toBe(409);
      expect(repo.setStatus).not.toHaveBeenCalled();
    });

    describe('admin rules (Stage 4)', () => {
      const set = (key: string, value: unknown) => settingRows.rows.push({ key, value });

      it('sends a publish to review when the approval toggle is on, from draft and from rejected', async () => {
        set('approval_required_products', true);
        repo.setStatus.mockResolvedValue(true);
        for (const from of ['draft', 'rejected'] as ProductStatus[]) {
          repo.get.mockResolvedValue(product({ status: from }));
          expect((await act('publish')).statusCode).toBe(200);
          expect(repo.setStatus).toHaveBeenLastCalledWith('b1', ID, from, 'pending_review');
        }
      });

      it('resuming a paused product skips review and the fee', async () => {
        set('approval_required_products', true);
        set('upload_payment_enabled', true);
        repo.get.mockResolvedValue(product({ status: 'paused' }));
        repo.setStatus.mockResolvedValue(true);
        expect((await act('publish')).statusCode).toBe(200);
        expect(repo.setStatus).toHaveBeenCalledWith('b1', ID, 'paused', 'active');
      });

      it('the toggle applies to the very next publish, on and off', async () => {
        repo.get.mockResolvedValue(product({ status: 'draft' }));
        repo.setStatus.mockResolvedValue(true);
        await act('publish');
        expect(repo.setStatus).toHaveBeenLastCalledWith('b1', ID, 'draft', 'active');
        set('approval_required_products', true);
        await act('publish');
        expect(repo.setStatus).toHaveBeenLastCalledWith('b1', ID, 'draft', 'pending_review');
        settingRows.rows = [];
        await act('publish');
        expect(repo.setStatus).toHaveBeenLastCalledWith('b1', ID, 'draft', 'active');
      });

      it('asks for the publishing fee (402) when it is on and not paid, and publishes once paid', async () => {
        set('upload_payment_enabled', true);
        set('upload_payment_amount_kobo', 75_000);
        repo.get.mockResolvedValue(product({ status: 'draft' }));
        const res = await act('publish');
        expect(res.statusCode).toBe(402);
        expect(res.json().error).toMatchObject({ code: 'PAYMENT_REQUIRED', details: { amountKobo: 75_000 }, message: expect.stringContaining('₦750') });
        expect(repo.setStatus).not.toHaveBeenCalled();

        repo.get.mockResolvedValue(product({ status: 'draft', uploadPaid: true }));
        repo.setStatus.mockResolvedValue(true);
        expect((await act('publish')).statusCode).toBe(200);
      });

      it('checks the store and the checklist before it asks for money', async () => {
        set('upload_payment_enabled', true);
        repo.get.mockResolvedValue(product({ status: 'draft', publishIssues: [{ field: 'media', message: 'Add at least one photo' }] }));
        expect((await act('publish')).statusCode).toBe(422);
        repo.getBusinessGate.mockResolvedValue({ status: 'pending', blockPublishing: false });
        expect((await act('publish')).statusCode).toBe(403);
      });

      it('fee and review combine: pay first, then land in review', async () => {
        set('upload_payment_enabled', true);
        set('approval_required_products', true);
        repo.get.mockResolvedValue(product({ status: 'rejected', uploadPaid: true }));
        repo.setStatus.mockResolvedValue(true);
        await act('publish');
        expect(repo.setStatus).toHaveBeenCalledWith('b1', ID, 'rejected', 'pending_review');
      });

      it('ignores a stored value that no longer passes the rules and uses the default', async () => {
        set('upload_payment_enabled', 'yes');
        repo.get.mockResolvedValue(product({ status: 'draft' }));
        repo.setStatus.mockResolvedValue(true);
        expect((await act('publish')).statusCode).toBe(200);
      });
    });

    it('detects a concurrent change instead of overwriting it', async () => {
      repo.get.mockResolvedValue(product({ status: 'active' }));
      repo.setStatus.mockResolvedValue(false);
      expect((await act('pause')).statusCode).toBe(409);
    });

    it('rejects an unknown action', async () => {
      expect((await act('explode')).statusCode).toBe(400);
    });
  });

  describe('delete and duplicate', () => {
    it('deletes drafts and rejected products, and removes their unused files', async () => {
      for (const status of ['draft', 'rejected'] as ProductStatus[]) {
        repo.get.mockResolvedValue(product({ status }));
        repo.remove.mockResolvedValue([own('a.webp')]);
        expect((await call('DELETE', `/seller/products/${ID}`, 'tok-seller')).statusCode).toBe(200);
      }
      await vi.waitFor(() => expect(storage.removeProductMedia).toHaveBeenCalledWith([`${SELLER}/a.webp`]));
    });

    it('never deletes a product that has been live (archive it instead)', async () => {
      for (const status of ['active', 'paused', 'sold_out', 'archived', 'pending_review'] as ProductStatus[]) {
        repo.get.mockResolvedValue(product({ status }));
        expect((await call('DELETE', `/seller/products/${ID}`, 'tok-seller')).statusCode).toBe(409);
      }
      expect(repo.remove).not.toHaveBeenCalled();
    });

    it('duplicates into a draft titled (copy), without ids', async () => {
      repo.get.mockResolvedValue(
        product({
          status: 'active',
          title: 'Leather tote bag',
          variationGroups: [{ id: ID, name: 'Size', required: true, sortOrder: 0, values: [{ id: ID, label: 'L', priceAdjustmentKobo: 1000, quantity: 4, skuSuffix: null, imageUrl: null, sortOrder: 0 }] }],
        }),
      );
      repo.create.mockResolvedValue({ ok: true, product: product({ title: 'Leather tote bag (copy)' }), orphans: [] });
      const res = await call('POST', `/seller/products/${ID}/duplicate`, 'tok-seller');
      expect(res.statusCode).toBe(201);
      const [, input, title] = repo.create.mock.calls[0]!;
      expect(title).toBe('Leather tote bag (copy)');
      expect(input.variationGroups[0]).not.toHaveProperty('id');
      expect(input.variationGroups[0].values[0]).not.toHaveProperty('id');
      expect(input.variationGroups[0].values[0]).toMatchObject({ label: 'L', priceAdjustmentKobo: 1000, quantity: 4 });
    });
  });

  describe('list', () => {
    it('passes filters through and builds a cursor from the last row', async () => {
      const row = { id: ID, status: 'draft', title: 'A', priceKobo: 1, priceMaxKobo: 1, coverUrl: null, categoryName: null, trackQuantity: false, stockQuantity: null, lowStockThreshold: null, lowStock: false, variationCount: 0, createdAt: 'x', updatedAt: 'y' };
      repo.list.mockResolvedValue({ rows: [{ ...row, cursorValue: '2026-12-03 05:30:00.5+01' }], hasMore: true });
      const res = await call('GET', '/seller/products?status=draft&q=tote&lowStock=true&limit=5', 'tok-seller');
      expect(res.statusCode).toBe(200);
      expect(repo.list).toHaveBeenCalledWith('b1', expect.objectContaining({ status: 'draft', q: 'tote', lowStock: true, limit: 5 }), null);
      const body = res.json();
      expect(body.items[0]).not.toHaveProperty('cursorValue');
      expect(body.nextCursor).toEqual(expect.any(String));
      expect(body.counts.all).toBe(0);

      repo.list.mockResolvedValue({ rows: [], hasMore: false });
      await call('GET', `/seller/products?cursor=${body.nextCursor}`, 'tok-seller');
      expect(repo.list.mock.calls.at(-1)![2]).toEqual({ v: '2026-12-03 05:30:00.5+01', id: ID });
    });

    it('rejects a forged cursor and an unknown status', async () => {
      expect((await call('GET', '/seller/products?cursor=abc', 'tok-seller')).statusCode).toBe(400);
      expect((await call('GET', '/seller/products?status=live', 'tok-seller')).statusCode).toBe(400);
      expect(repo.list).not.toHaveBeenCalled();
    });
  });
});
