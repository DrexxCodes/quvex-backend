import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/modules/auth/types.js';
import type * as CatalogRepository from '../src/modules/catalog/repository.js';
import type { Category } from '../src/modules/catalog/types.js';

process.env.LOG_LEVEL = 'silent';

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

const contexts: Record<string, AuthContext> = {
  'tok-user': { userId: 'u1', email: 'u@x.com', role: 'user', business: null },
  'tok-seller': { userId: 's1', email: 's@x.com', role: 'seller', business: { id: 'b1', status: 'active' } },
  'tok-admin': { userId: 'a1', email: 'a@x.com', role: 'admin', business: null, admin: { isSuper: true, active: true, scopes: [] } },
};

const category: Category = {
  id: ID,
  name: 'Phones',
  slug: 'phones',
  description: null,
  icon: 'smartphone',
  imageUrl: null,
  sortOrder: 0,
  isActive: true,
  productCount: 7,
  subCategories: [{ id: ID2, categoryId: ID, name: 'Android', slug: 'android', sortOrder: 0, isActive: true }],
};

const repo = vi.hoisted(() => ({
  listCategories: vi.fn(),
  getCategoryBySlug: vi.fn(),
  listProducts: vi.fn(),
}));
const adminRepo = vi.hoisted(() => ({
  getCategory: vi.fn(),
  createCategory: vi.fn(),
  updateCategory: vi.fn(),
  countCategoryProducts: vi.fn(),
  deleteCategory: vi.fn(),
  reorderCategories: vi.fn(),
  createSubCategory: vi.fn(),
  updateSubCategory: vi.fn(),
  countSubCategoryProducts: vi.fn(),
  deleteSubCategory: vi.fn(),
  reorderSubCategories: vi.fn(),
  recount: vi.fn(),
}));

vi.mock('../src/modules/catalog/repository.js', async (orig) => ({
  ...(await orig<typeof CatalogRepository>()),
  catalogRepository: repo,
}));
vi.mock('../src/modules/catalog/admin.repository.js', () => ({ adminCatalogRepository: adminRepo }));
vi.mock('../src/modules/auth/repository.js', () => ({ authRepository: { loadContext: async () => null, usernameTaken: async () => false } }));

describe('catalog http', () => {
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
    vi.clearAllMocks();
    repo.listProducts.mockResolvedValue({ rows: [], hasMore: false });
  });

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, token?: string, payload?: unknown) =>
    app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}), headers: token ? { authorization: `Bearer ${token}` } : {} });

  describe('public reads', () => {
    it('lists categories with counts and edge cache headers', async () => {
      repo.listCategories.mockResolvedValue([category]);
      const res = await call('GET', '/catalog/categories');
      expect(res.statusCode).toBe(200);
      expect(res.json().categories[0]).toMatchObject({ slug: 'phones', productCount: 7 });
      expect(res.headers['cache-control']).toMatch(/s-maxage=30/);
      expect(repo.listCategories).toHaveBeenCalledWith(false); // inactive ones never leak to the public endpoint
    });

    it('404s an unknown category and 400s a malformed slug', async () => {
      repo.getCategoryBySlug.mockResolvedValue(null);
      expect((await call('GET', '/catalog/categories/nope')).statusCode).toBe(404);
      expect((await call('GET', '/catalog/categories/Bad%20Slug!')).statusCode).toBe(400);
    });

    it('passes parsed filters to the repository with safe defaults', async () => {
      await call('GET', '/catalog/products?category=phones&sub=android&q=%20iphone%20&minPrice=100000&maxPrice=900000&condition=new,used&inStock=true');
      const [filters, cursor] = repo.listProducts.mock.calls[0]!;
      expect(filters).toMatchObject({
        category: 'phones', sub: 'android', q: 'iphone', minPrice: 100000, maxPrice: 900000,
        condition: ['new', 'used'], inStock: true, sort: 'new', limit: 20,
      });
      expect(cursor).toBeNull();
    });

    it('rejects bad filters', async () => {
      for (const qs of ['sub=android', 'minPrice=9&maxPrice=1', 'sort=cheapest', 'limit=500', 'condition=broken', 'inStock=maybe', 'minPrice=-5']) {
        expect((await call('GET', `/catalog/products?${qs}`)).statusCode, qs).toBe(400);
      }
    });

    it('returns a cursor only when more rows exist and the cursor works for the same sort only', async () => {
      const row = (n: number) => ({
        id: `00000000-0000-4000-8000-00000000000${n}`, title: `Item ${n}`, price_kobo: '500000', compare_at_price_kobo: null, cover_url: null,
        condition: 'new', in_stock: true, needs_options: false, store_name: 'S', username: 's', logo_url: null, cursor_value: '500000',
      });
      repo.listProducts.mockResolvedValue({ rows: [row(1), row(2)], hasMore: true });
      const first = (await call('GET', '/catalog/products?sort=price_asc&limit=2')).json();
      expect(first.items).toHaveLength(2);
      expect(first.items[0]).toMatchObject({ priceKobo: 500000, seller: { username: 's' } });
      expect(first.nextCursor).toBeTruthy();

      repo.listProducts.mockResolvedValue({ rows: [row(3)], hasMore: false });
      const next = await call('GET', `/catalog/products?sort=price_asc&limit=2&cursor=${first.nextCursor}`);
      expect(next.json().nextCursor).toBeNull();
      expect(repo.listProducts.mock.calls.at(-1)![1]).toMatchObject({ v: '500000' });

      const wrongSort = await call('GET', `/catalog/products?sort=new&cursor=${first.nextCursor}`);
      expect(wrongSort.statusCode).toBe(400);
    });
  });

  describe('admin guards', () => {
    const routes: Array<['GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', string, unknown?]> = [
      ['GET', '/admin/catalogue/categories'],
      ['POST', '/admin/catalogue/categories', { name: 'Phones' }],
      ['PATCH', `/admin/catalogue/categories/${ID}`, { name: 'Phones' }],
      ['DELETE', `/admin/catalogue/categories/${ID}`],
      ['PUT', '/admin/catalogue/categories/order', { ids: [ID] }],
      ['POST', `/admin/catalogue/categories/${ID}/sub-categories`, { name: 'Android' }],
      ['PUT', `/admin/catalogue/categories/${ID}/sub-categories/order`, { ids: [ID2] }],
      ['PATCH', `/admin/catalogue/sub-categories/${ID2}`, { name: 'Android' }],
      ['DELETE', `/admin/catalogue/sub-categories/${ID2}`],
      ['POST', '/admin/catalogue/recount'],
    ];

    it('answers 401 to guests and 403 to buyers and sellers on every admin route', async () => {
      for (const [method, url, body] of routes) {
        expect((await call(method, url, undefined, body)).statusCode, `guest ${method} ${url}`).toBe(401);
        expect((await call(method, url, 'tok-user', body)).statusCode, `user ${method} ${url}`).toBe(403);
        expect((await call(method, url, 'tok-seller', body)).statusCode, `seller ${method} ${url}`).toBe(403);
      }
      expect(Object.values(adminRepo).every((fn) => fn.mock.calls.length === 0)).toBe(true);
    });
  });

  describe('admin writes', () => {
    it('validates before touching the database', async () => {
      const bad = [
        ['POST', '/admin/catalogue/categories', { name: 'A' }],
        ['POST', '/admin/catalogue/categories', { name: 'Phones', slug: 'Not A Slug' }],
        ['POST', '/admin/catalogue/categories', { name: 'Phones', icon: 'has space' }],
        ['PATCH', `/admin/catalogue/categories/${ID}`, {}],
        ['PATCH', '/admin/catalogue/categories/not-a-uuid', { name: 'Phones' }],
        ['PUT', '/admin/catalogue/categories/order', { ids: [ID, ID] }],
        ['PUT', '/admin/catalogue/categories/order', { ids: [] }],
      ] as const;
      for (const [method, url, body] of bad) expect((await call(method, url, 'tok-admin', body)).statusCode, `${method} ${url}`).toBe(400);
      expect(adminRepo.createCategory).not.toHaveBeenCalled();
    });

    it('makes the slug from the name and retries with -2 when an auto slug clashes', async () => {
      adminRepo.createCategory.mockResolvedValueOnce({ ok: false, reason: 'slug_taken' }).mockResolvedValueOnce({ ok: true, value: ID });
      adminRepo.getCategory.mockResolvedValue({ ...category, slug: 'phones-and-tablets-2' });
      const res = await call('POST', '/admin/catalogue/categories', 'tok-admin', { name: 'Phones & Tablets' });
      expect(res.statusCode).toBe(201);
      expect(adminRepo.createCategory.mock.calls.map((c) => c[0].slug)).toEqual(['phones-and-tablets', 'phones-and-tablets-2']);
    });

    it('never rewrites a slug the admin typed: a clash is a 409', async () => {
      adminRepo.createCategory.mockResolvedValue({ ok: false, reason: 'slug_taken' });
      const res = await call('POST', '/admin/catalogue/categories', 'tok-admin', { name: 'Phones', slug: 'phones' });
      expect(res.statusCode).toBe(409);
      expect(adminRepo.createCategory).toHaveBeenCalledTimes(1);
    });

    it('refuses to delete a category or sub category that products use', async () => {
      adminRepo.getCategory.mockResolvedValue(category);
      adminRepo.countCategoryProducts.mockResolvedValue(3);
      const res = await call('DELETE', `/admin/catalogue/categories/${ID}`, 'tok-admin');
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toMatch(/3 products/);
      expect(adminRepo.deleteCategory).not.toHaveBeenCalled();

      adminRepo.countSubCategoryProducts.mockResolvedValue(1);
      expect((await call('DELETE', `/admin/catalogue/sub-categories/${ID2}`, 'tok-admin')).json().error.message).toMatch(/1 product\./);
    });

    it('deletes an unused category and reports a missing one as 404', async () => {
      adminRepo.getCategory.mockResolvedValue(category);
      adminRepo.countCategoryProducts.mockResolvedValue(0);
      adminRepo.deleteCategory.mockResolvedValue('deleted');
      expect((await call('DELETE', `/admin/catalogue/categories/${ID}`, 'tok-admin')).json()).toEqual({ ok: true });
      adminRepo.getCategory.mockResolvedValue(null);
      expect((await call('DELETE', `/admin/catalogue/categories/${ID}`, 'tok-admin')).statusCode).toBe(404);
    });

    it('rejects a reorder that names unknown ids', async () => {
      adminRepo.reorderCategories.mockResolvedValue(false);
      expect((await call('PUT', '/admin/catalogue/categories/order', 'tok-admin', { ids: [ID, ID2] })).statusCode).toBe(400);
    });

    it('reports how many counts the recount repaired', async () => {
      adminRepo.recount.mockResolvedValue(2);
      expect((await call('POST', '/admin/catalogue/recount', 'tok-admin')).json()).toEqual({ corrected: 2 });
    });
  });
});
