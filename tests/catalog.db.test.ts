/**
 * Database tests for the catalogue: product_count triggers, RLS, composite integrity, and the real
 * storefront and admin queries. Runs only when TEST_DATABASE_URL points at a throwaway Postgres (it DROPS schemas).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { adminCatalogRepository } from '../src/modules/catalog/admin.repository.js';
import type { catalogRepository } from '../src/modules/catalog/repository.js';
import { asRole, resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;

const U = {
  admin: 'aaaaaaaa-0000-4000-8000-000000000001',
  alice: 'aaaaaaaa-0000-4000-8000-000000000002',
  bob: 'aaaaaaaa-0000-4000-8000-000000000003',
  buyer: 'aaaaaaaa-0000-4000-8000-000000000004',
};

describe.skipIf(!url)('catalogue database', () => {
  let client: pg.Client;
  let aliceBiz: string;
  let bobBiz: string;
  let phones: string;
  let fashion: string;
  let android: string;
  let ios: string;
  let shirts: string;

  const count = async (id: string) => (await client.query('select product_count from public.categories where id = $1', [id])).rows[0].product_count as number;
  const truth = async (id: string) =>
    Number((await client.query(
      `select count(*) n from public.products p join public.businesses b on b.id = p.business_id
        where p.category_id = $1 and p.status in ('active','sold_out') and b.status <> 'banned'`, [id])).rows[0].n);

  async function addProduct(o: { biz?: string; cat: string; sub?: string | null; title?: string; price?: number; status?: string; condition?: string; track?: boolean; stock?: number | null; tags?: string[]; sales?: number }) {
    const { rows } = await client.query(
      `insert into public.products (business_id, category_id, sub_category_id, title, price_kobo, status, condition, track_quantity, stock_quantity, tags, sales_count)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [o.biz ?? aliceBiz, o.cat, o.sub ?? null, o.title ?? 'Test product', o.price ?? 100000, o.status ?? 'active', o.condition ?? 'new', o.track ?? false, o.stock ?? null, o.tags ?? [], o.sales ?? 0],
    );
    return rows[0].id as string;
  }

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await resetDatabase(client);
    await client.query(`
      insert into auth.users (id, email) values
        ('${U.admin}', 'admin@x.com'), ('${U.alice}', 'alice@x.com'), ('${U.bob}', 'bob@x.com'), ('${U.buyer}', 'buyer@x.com');
      update public.profiles set role = 'admin' where id = '${U.admin}';
    `);
    aliceBiz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Alice Store', 'alice_store', '0800', 'active') returning id`)).rows[0].id;
    bobBiz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.bob}', 'Bob Store', 'bob_store', '0801', 'active') returning id`)).rows[0].id;
    phones = (await client.query(`insert into public.categories (name, slug, sort_order) values ('Phones', 'phones', 0) returning id`)).rows[0].id;
    fashion = (await client.query(`insert into public.categories (name, slug, sort_order) values ('Fashion', 'fashion', 1) returning id`)).rows[0].id;
    android = (await client.query(`insert into public.sub_categories (category_id, name, slug) values ($1, 'Android', 'android') returning id`, [phones])).rows[0].id;
    ios = (await client.query(`insert into public.sub_categories (category_id, name, slug) values ($1, 'iPhone', 'iphone') returning id`, [phones])).rows[0].id;
    shirts = (await client.query(`insert into public.sub_categories (category_id, name, slug) values ($1, 'Shirts', 'shirts') returning id`, [fashion])).rows[0].id;
    // the process-wide pool used by the repositories
    process.env.DATABASE_URL = url;
  });

  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await client.end();
  });

  describe('constraints', () => {
    it('keeps slugs unique and url safe, and sub category slugs unique per category only', async () => {
      await expect(client.query(`insert into public.categories (name, slug) values ('Dup', 'phones')`)).rejects.toThrow(/duplicate key/);
      await expect(client.query(`insert into public.categories (name, slug) values ('Bad', 'bad slug')`)).rejects.toThrow(/check constraint/);
      await expect(client.query(`insert into public.categories (name, slug) values ('Caps', 'Phones-2')`)).rejects.toThrow(/check constraint/);
      await expect(client.query(`insert into public.sub_categories (category_id, name, slug) values ($1, 'Android again', 'android')`, [phones])).rejects.toThrow(/duplicate key/);
      await client.query('begin');
      await client.query(`insert into public.sub_categories (category_id, name, slug) values ($1, 'Android too', 'android')`, [fashion]); // same slug, other category
      await client.query('rollback');
    });

    it('refuses a sub category that belongs to a different category', async () => {
      await expect(addProduct({ cat: phones, sub: shirts })).rejects.toThrow(/products_sub_category_fk/);
      await expect(addProduct({ cat: phones, sub: android })).resolves.toBeTruthy();
      await client.query(`delete from public.products where category_id = $1`, [phones]);
    });

    it('rejects a compare-at price that is not above the price', async () => {
      await expect(client.query(`insert into public.products (business_id, category_id, title, price_kobo, compare_at_price_kobo) values ($1,$2,'Nope nope',500,500)`, [aliceBiz, phones])).rejects.toThrow(/check constraint/);
    });

    it('blocks deleting a category that still has products', async () => {
      const id = await addProduct({ cat: fashion, status: 'draft' });
      await expect(client.query('delete from public.categories where id = $1', [fashion])).rejects.toThrow(/foreign key/);
      await client.query('delete from public.products where id = $1', [id]);
    });
  });

  describe('product_count triggers', () => {
    it('counts only live and sold out products', async () => {
      const before = await count(phones);
      await addProduct({ cat: phones, status: 'draft' });
      await addProduct({ cat: phones, status: 'pending_review' });
      await addProduct({ cat: phones, status: 'rejected' });
      await addProduct({ cat: phones, status: 'paused' });
      await addProduct({ cat: phones, status: 'archived' });
      expect(await count(phones)).toBe(before);
      await addProduct({ cat: phones, status: 'active' });
      await addProduct({ cat: phones, status: 'sold_out' });
      expect(await count(phones)).toBe(before + 2);
      await client.query(`delete from public.products where category_id = $1`, [phones]);
      expect(await count(phones)).toBe(0);
    });

    it('follows publish, approval, unpublish and delete', async () => {
      const id = await addProduct({ cat: phones, status: 'draft' });
      expect(await count(phones)).toBe(0);
      await client.query(`update public.products set status = 'pending_review' where id = $1`, [id]);
      expect(await count(phones)).toBe(0);
      await client.query(`update public.products set status = 'active' where id = $1`, [id]); // approved
      expect(await count(phones)).toBe(1);
      await client.query(`update public.products set status = 'sold_out' where id = $1`, [id]); // still listed
      expect(await count(phones)).toBe(1);
      await client.query(`update public.products set status = 'paused' where id = $1`, [id]);
      expect(await count(phones)).toBe(0);
      await client.query(`update public.products set status = 'active' where id = $1`, [id]);
      await client.query(`update public.products set status = 'rejected' where id = $1`, [id]);
      expect(await count(phones)).toBe(0);
      await client.query(`update public.products set status = 'active' where id = $1`, [id]);
      expect(await count(phones)).toBe(1);
      await client.query('delete from public.products where id = $1', [id]);
      expect(await count(phones)).toBe(0);
    });

    it('does not change on edits that do not touch visibility', async () => {
      const id = await addProduct({ cat: phones });
      await client.query(`update public.products set title = 'Renamed product', price_kobo = 5 where id = $1`, [id]);
      expect(await count(phones)).toBe(1);
      await client.query('delete from public.products where id = $1', [id]);
    });

    it('moves the count when a listed product changes category, and not for an unlisted one', async () => {
      const live = await addProduct({ cat: phones });
      const draft = await addProduct({ cat: phones, status: 'draft' });
      await client.query(`update public.products set category_id = $2 where id = $1`, [live, fashion]);
      await client.query(`update public.products set category_id = $2 where id = $1`, [draft, fashion]);
      expect([await count(phones), await count(fashion)]).toEqual([0, 1]);
      await client.query('delete from public.products where id in ($1, $2)', [live, draft]);
      expect(await count(fashion)).toBe(0);
    });

    it('hides a banned seller\'s products from the counts and restores them on unban', async () => {
      await addProduct({ cat: phones, biz: bobBiz });
      await addProduct({ cat: phones, biz: bobBiz });
      await addProduct({ cat: phones, biz: aliceBiz });
      expect(await count(phones)).toBe(3);
      await client.query(`update public.businesses set status = 'banned' where id = $1`, [bobBiz]);
      expect(await count(phones)).toBe(1);
      await client.query(`update public.businesses set status = 'suspended' where id = $1`, [bobBiz]); // suspended sellers stay visible
      expect(await count(phones)).toBe(3);
      await client.query(`update public.businesses set status = 'active' where id = $1`, [bobBiz]);
      expect(await count(phones)).toBe(3);
      await client.query(`delete from public.products where category_id = $1`, [phones]);
    });

    it('never drifts from the truth over many random changes, and recount repairs forced drift', async () => {
      const cats = [phones, fashion];
      const statuses = ['draft', 'pending_review', 'active', 'sold_out', 'paused', 'rejected', 'archived'];
      const ids: string[] = [];
      let seed = 42;
      const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
      for (let i = 0; i < 120; i++) {
        const roll = rnd(4);
        if (roll === 0 || ids.length < 5) ids.push(await addProduct({ cat: cats[rnd(2)]!, status: statuses[rnd(7)]!, biz: rnd(2) ? aliceBiz : bobBiz }));
        else if (roll === 1) await client.query('update public.products set status = $2 where id = $1', [ids[rnd(ids.length)], statuses[rnd(7)]]);
        else if (roll === 2) await client.query('update public.products set category_id = $2 where id = $1', [ids[rnd(ids.length)], cats[rnd(2)]]);
        else {
          const [gone] = ids.splice(rnd(ids.length), 1);
          await client.query('delete from public.products where id = $1', [gone]);
        }
      }
      for (const id of cats) expect(await count(id)).toBe(await truth(id));

      await client.query(`update public.categories set product_count = product_count + 9 where id = $1`, [phones]);
      const { rows } = await client.query('select public.recount_categories(null) as n');
      expect(rows[0].n).toBe(1);
      for (const id of cats) expect(await count(id)).toBe(await truth(id));
      await client.query('delete from public.products');
      expect([await count(phones), await count(fashion)]).toEqual([0, 0]);
    });

    it('does not let signed-in users run the repair function', async () => {
      await expect(asRole(client, U.admin, () => client.query('select public.recount_categories(null)'))).rejects.toThrow(/permission denied/);
    });
  });

  describe('row level security', () => {
    it('shows anon only active categories, active sub categories and listed products from open stores', async () => {
      const hidden = (await client.query(`insert into public.categories (name, slug, is_active) values ('Hidden', 'hidden', false) returning id`)).rows[0].id;
      const off = (await client.query(`insert into public.sub_categories (category_id, name, slug, is_active) values ($1, 'Off', 'off', false) returning id`, [phones])).rows[0].id;
      try {
        await addProduct({ cat: phones, title: 'Live phone' });
        await addProduct({ cat: phones, title: 'Draft phone', status: 'draft' });
        await addProduct({ cat: hidden, title: 'In hidden category' });
        await client.query(`update public.businesses set status = 'banned' where id = $1`, [bobBiz]);
        await addProduct({ cat: phones, biz: bobBiz, title: 'Banned seller phone' });

        const list = (id: string | null, sql: string, col: string) => asRole(client, id, async () => (await client.query(sql)).rows.map((r) => r[col]));
        expect(await list(null, 'select slug from public.categories order by slug', 'slug')).toEqual(['fashion', 'phones']);
        expect(await list(null, 'select slug from public.sub_categories order by slug', 'slug')).toEqual(['android', 'iphone', 'shirts']);
        expect(await list(null, 'select title from public.products', 'title')).toEqual(['Live phone']);

        // owners see all of their own products (even in an inactive category), buyers only the public set, admins everything
        expect(await list(U.alice, 'select title from public.products order by title', 'title')).toEqual(['Draft phone', 'In hidden category', 'Live phone']);
        expect(await list(U.bob, 'select title from public.products order by title', 'title')).toEqual(['Banned seller phone', 'Live phone']);
        expect(await list(U.buyer, 'select title from public.products', 'title')).toEqual(['Live phone']);
        expect(await list(U.admin, 'select title from public.products', 'title')).toHaveLength(4);
        expect(await list(U.admin, 'select slug from public.categories', 'slug')).toHaveLength(3);
        expect(await list(U.buyer, 'select slug from public.categories', 'slug')).toHaveLength(2);
      } finally {
        await client.query('delete from public.products');
        await client.query(`update public.businesses set status = 'active' where id = $1`, [bobBiz]);
        await client.query('delete from public.categories where id = $1', [hidden]);
        await client.query('delete from public.sub_categories where id = $1', [off]);
      }
    });

    it('blocks every client-side write to the catalogue', async () => {
      await client.query(`grant insert, update, delete on public.categories, public.sub_categories, public.products to authenticated`);
      const update = await asRole(client, U.admin, () => client.query(`update public.categories set name = 'Hacked' where id = $1`, [phones]));
      expect(update.rowCount).toBe(0);
      await expect(asRole(client, U.admin, () => client.query(`insert into public.categories (name, slug) values ('Sneaky', 'sneaky')`))).rejects.toThrow(/row-level security/);
      await expect(asRole(client, U.alice, () => client.query(`insert into public.products (business_id, category_id, title, price_kobo, status) values ($1,$2,'Self publish',1,'active')`, [aliceBiz, phones]))).rejects.toThrow(/row-level security/);
      await client.query(`revoke insert, update, delete on public.categories, public.sub_categories, public.products from authenticated`);
    });
  });

  describe('storefront queries', () => {
    let repo: typeof catalogRepository;
    const seeded: Record<string, string> = {};
    const filters = (o: Partial<Parameters<typeof catalogRepository.listProducts>[0]> = {}) => ({ sort: 'new' as const, limit: 20, ...o });
    const titles = async (o = {}, cursor = null) => (await repo.listProducts(filters(o), cursor)).rows.map((r) => r.title);

    beforeAll(async () => {
      ({ catalogRepository: repo } = await import('../src/modules/catalog/repository.js'));
      const mk = async (key: string, o: Parameters<typeof addProduct>[0]) => (seeded[key] = await addProduct(o));
      await mk('a', { cat: phones, sub: android, title: 'Samsung Galaxy A15', price: 15_000_000, condition: 'new', tags: ['samsung', 'android'], sales: 5 });
      await mk('b', { cat: phones, sub: android, title: 'Tecno Spark 20', price: 9_000_000, condition: 'new', track: true, stock: 0 });
      await mk('c', { cat: phones, sub: ios, title: 'iPhone 12 (used)', price: 35_000_000, condition: 'used', sales: 9, tags: ['apple'] });
      await mk('d', { cat: phones, sub: ios, title: 'iPhone 13 refurbished', price: 45_000_000, condition: 'refurbished', track: true, stock: 3 });
      await mk('e', { cat: phones, title: '100% genuine charger', price: 500_000 });
      await mk('f', { cat: fashion, sub: shirts, title: 'Ankara shirt', price: 800_000 });
      await mk('g', { cat: phones, title: 'Sold out phone', price: 1_000_000, status: 'sold_out' });
      await mk('h', { cat: phones, title: 'Hidden draft phone', status: 'draft' });
    });

    it('scopes to a category and a sub category', async () => {
      expect((await titles({ category: 'fashion' })).sort()).toEqual(['Ankara shirt']);
      expect((await titles({ category: 'phones', sub: 'iphone' })).sort()).toEqual(['iPhone 12 (used)', 'iPhone 13 refurbished']);
      expect(await titles({ category: 'phones', sub: 'shirts' })).toEqual([]); // sub from another category matches nothing
      expect(await titles({ category: 'no-such' })).toEqual([]);
      expect((await titles({})).length).toBe(7); // site wide: every listed product, never the draft
    });

    it('filters by price range in kobo, condition and in stock', async () => {
      expect((await titles({ category: 'phones', minPrice: 9_000_000, maxPrice: 35_000_000 })).sort()).toEqual(['Samsung Galaxy A15', 'Tecno Spark 20', 'iPhone 12 (used)']);
      expect((await titles({ category: 'phones', condition: ['used', 'refurbished'] })).sort()).toEqual(['iPhone 12 (used)', 'iPhone 13 refurbished']);
      const inStock = (await titles({ category: 'phones', inStock: true })).sort();
      expect(inStock).not.toContain('Tecno Spark 20'); // tracked, zero units
      expect(inStock).not.toContain('Sold out phone');
      expect(inStock).toContain('iPhone 13 refurbished'); // tracked, 3 units
      expect(inStock).toContain('Samsung Galaxy A15'); // not tracked means always purchasable
      const rows = (await repo.listProducts(filters({ category: 'phones' }), null)).rows;
      expect(rows.find((r) => r.title === 'Tecno Spark 20')?.in_stock).toBe(false);
      expect(rows.find((r) => r.title === 'Sold out phone')?.in_stock).toBe(false);
    });

    it('searches titles by partial words (every word must match) and by exact tag', async () => {
      expect(await titles({ category: 'phones', q: 'galax' })).toEqual(['Samsung Galaxy A15']);
      expect((await titles({ q: 'IPHONE' })).sort()).toEqual(['iPhone 12 (used)', 'iPhone 13 refurbished']);
      expect(await titles({ q: 'iphone 13' })).toEqual(['iPhone 13 refurbished']);
      expect(await titles({ q: 'apple' })).toEqual(['iPhone 12 (used)']); // tag match
      expect(await titles({ q: 'galaxy tecno' })).toEqual([]);
    });

    it('treats search text as text, not as a pattern or SQL', async () => {
      expect(await titles({ q: '100%' })).toEqual(['100% genuine charger']);
      expect(await titles({ q: '%' })).toEqual(['100% genuine charger']); // literal percent sign, not "match everything"
      expect(await titles({ q: "x'; drop table public.products; --" })).toEqual([]);
      expect((await client.query('select count(*) n from public.products')).rows[0].n).toBe('8');
    });

    it('sorts by price and popularity', async () => {
      const low = await titles({ category: 'phones', sort: 'price_asc' });
      expect(low[0]).toBe('100% genuine charger');
      expect(low.at(-1)).toBe('iPhone 13 refurbished');
      expect((await titles({ category: 'phones', sort: 'price_desc' }))[0]).toBe('iPhone 13 refurbished');
      expect((await titles({ category: 'phones', sort: 'popular' })).slice(0, 2)).toEqual(['iPhone 12 (used)', 'Samsung Galaxy A15']);
    });

    it('pages through everything exactly once for every sort, with no repeats or gaps', async () => {
      const { decodeCursor, encodeCursor } = await import('../src/modules/catalog/cursor.js');
      // ties on price and sales force the id tie breaker to do its job
      for (let i = 0; i < 6; i++) await addProduct({ cat: fashion, title: `Tied item ${i}`, price: 777_000, sales: 1 });
      for (const sort of ['new', 'price_asc', 'price_desc', 'popular'] as const) {
        const seen: string[] = [];
        let cursor = null as ReturnType<typeof decodeCursor> | null;
        for (let page = 0; page < 20; page++) {
          const { rows, hasMore } = await repo.listProducts(filters({ category: 'fashion', sort, limit: 2 }), cursor);
          seen.push(...rows.map((r) => r.id));
          if (!hasMore) break;
          const last = rows.at(-1)!;
          cursor = decodeCursor(encodeCursor({ s: sort, v: last.cursor_value, id: last.id }), sort);
        }
        const all = (await repo.listProducts(filters({ category: 'fashion', sort, limit: 50 }), null)).rows.map((r) => r.id);
        expect(all).toHaveLength(7);
        expect(seen, sort).toEqual(all);
        expect(new Set(seen).size).toBe(seen.length);
      }
      await client.query(`delete from public.products where title like 'Tied item%'`);
    });

    it('returns categories with nested sub categories and counts in one call, hiding inactive ones from the public', async () => {
      const list = await repo.listCategories(false);
      expect(list.map((c) => c.slug)).toEqual(['phones', 'fashion']); // sort_order, not alphabetical
      const p = list.find((c) => c.slug === 'phones')!;
      expect(p.productCount).toBe(await truth(phones));
      expect(p.subCategories.map((s) => s.slug)).toEqual(['android', 'iphone']);
      expect(await repo.getCategoryBySlug('phones')).toMatchObject({ name: 'Phones' });
      expect(await repo.getCategoryBySlug('missing')).toBeNull();
    });
  });

  describe('admin repository', () => {
    let admin: typeof adminCatalogRepository;
    beforeAll(async () => {
      ({ adminCatalogRepository: admin } = await import('../src/modules/catalog/admin.repository.js'));
    });

    it('creates at the end of the order, reports slug clashes and edits only what was sent', async () => {
      const made = await admin.createCategory({ name: 'Books', slug: 'books', isActive: true });
      expect(made.ok).toBe(true);
      const id = (made as { value: string }).value;
      expect((await admin.getCategory(id))?.sortOrder).toBe(2);
      expect(await admin.createCategory({ name: 'Books 2', slug: 'books', isActive: true })).toEqual({ ok: false, reason: 'slug_taken' });

      await admin.updateCategory(id, { icon: 'book-open', description: 'Read more' });
      await admin.updateCategory(id, { description: null });
      expect(await admin.getCategory(id)).toMatchObject({ name: 'Books', icon: 'book-open', description: null });
      expect(await admin.updateCategory(id, { slug: 'phones' })).toEqual({ ok: false, reason: 'slug_taken' });
      expect(await admin.updateCategory('99999999-9999-4999-8999-999999999999', { name: 'Ghost' })).toEqual({ ok: false, reason: 'not_found' });
      expect(await admin.deleteCategory(id)).toBe('deleted');
      expect(await admin.deleteCategory(id)).toBe('not_found');
    });

    it('reorders categories and sub categories, refusing ids that do not exist or belong elsewhere', async () => {
      expect(await admin.reorderCategories([fashion, phones])).toBe(true);
      expect((await (await import('../src/modules/catalog/repository.js')).catalogRepository.listCategories(true)).map((c) => c.slug)).toEqual(['fashion', 'phones']);
      expect(await admin.reorderCategories([phones, '99999999-9999-4999-8999-999999999999'])).toBe(false);

      expect(await admin.reorderSubCategories(phones, [ios, android])).toBe(true);
      expect((await admin.getCategory(phones))?.subCategories.map((s) => s.slug)).toEqual(['iphone', 'android']);
      expect(await admin.reorderSubCategories(phones, [shirts, android])).toBe(false); // shirts belongs to fashion
    });

    it('adds, edits and deletes sub categories, and refuses deleting ones in use', async () => {
      const existing = (await admin.getCategory(phones))!.subCategories.map((x) => x.sortOrder);
      const made = await admin.createSubCategory(phones, { name: 'Feature phones', slug: 'feature-phones', isActive: true });
      expect(made.ok).toBe(true);
      const sub = (made as { ok: true; value: { id: string; sortOrder: number } }).value;
      expect(sub.sortOrder).toBe(Math.max(...existing) + 1); // always appended after the current last
      expect(await admin.createSubCategory(phones, { name: 'Dup', slug: 'android', isActive: true })).toEqual({ ok: false, reason: 'slug_taken' });
      expect(await admin.createSubCategory('99999999-9999-4999-8999-999999999999', { name: 'Orphan', slug: 'orphan', isActive: true })).toEqual({ ok: false, reason: 'not_found' });
      expect((await admin.updateSubCategory(sub.id, { isActive: false }) as { value: { isActive: boolean } }).value.isActive).toBe(false);

      const used = await addProduct({ cat: phones, sub: sub.id, status: 'draft' });
      expect(await admin.countSubCategoryProducts(sub.id)).toBe(1);
      expect(await admin.deleteSubCategory(sub.id)).toBe('in_use');
      await client.query('delete from public.products where id = $1', [used]);
      expect(await admin.deleteSubCategory(sub.id)).toBe('deleted');
    });

    it('counts every product status when deciding if a category can be deleted, and recount reports drift', async () => {
      const id = await addProduct({ cat: fashion, status: 'draft' });
      expect(await admin.countCategoryProducts(fashion)).toBeGreaterThanOrEqual(1);
      expect(await admin.deleteCategory(fashion)).toBe('in_use');
      await client.query('delete from public.products where id = $1', [id]);
      await client.query(`update public.categories set product_count = 5 where id = $1`, [fashion]);
      expect(await admin.recount()).toBe(1);
      expect(await admin.recount()).toBe(0);
    });
  });
});
