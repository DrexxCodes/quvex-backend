/**
 * Database tests for Stage 3: draft rules, media cover trigger, variations, stock function and movements, RLS,
 * and the real repository (whole-product save, duplicate, delete). Needs TEST_DATABASE_URL (it DROPS schemas).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { productsRepository } from '../src/modules/products/repository.js';
import type { ProductInput, SellerContext } from '../src/modules/products/types.js';
import { asRole, resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const U = { alice: 'aaaaaaaa-0000-4000-8000-000000000002', bob: 'aaaaaaaa-0000-4000-8000-000000000003' };
const img = (n: string) => `https://proj.supabase.co/storage/v1/object/public/product-media/${U.alice}/${n}.webp`;

const blank: ProductInput = {
  title: 'Leather tote bag', description: 'Hand stitched leather tote.', categoryId: null, subCategoryId: null, priceKobo: 500_000, compareAtPriceKobo: null,
  condition: 'new', tags: [], sku: null, trackQuantity: false, stockQuantity: null, lowStockThreshold: null, fulfilmentNote: null, media: [], variationGroups: [],
};

describe.skipIf(!url)('products database', () => {
  let client: pg.Client;
  let alice: SellerContext;
  let bob: SellerContext;
  let bags: string;
  let repo: typeof productsRepository;

  const count = async () => (await client.query('select product_count from public.categories where id = $1', [bags])).rows[0].product_count as number;
  const movements = async (id: string) => (await client.query('select kind, delta, quantity_after, variation_label from public.inventory_movements where product_id = $1 order by created_at, id', [id])).rows;
  const input = (over: Partial<ProductInput> = {}): ProductInput => ({ ...blank, categoryId: bags, ...over });
  const mk = async (over: Partial<ProductInput> = {}, ctx = alice) => {
    const r = await repo.create(ctx, input(over), over.title ?? 'Leather tote bag');
    if (!r.ok) throw new Error(r.reason);
    return r.product;
  };
  const save = async (id: string, over: Partial<ProductInput>, ctx = alice) => {
    const r = await repo.update(ctx, id, input(over), over.title ?? 'Leather tote bag', () => undefined);
    if (!r.ok) throw new Error(r.reason);
    return r.product;
  };
  const asInput = (p: Awaited<ReturnType<typeof mk>>): ProductInput => ({
    ...input(), title: p.title, priceKobo: p.priceKobo, trackQuantity: p.trackQuantity, stockQuantity: p.stockQuantity, lowStockThreshold: p.lowStockThreshold,
    media: p.media.map((m) => ({ kind: m.kind, url: m.url })),
    variationGroups: p.variationGroups.map((g) => ({ id: g.id, name: g.name, required: g.required, values: g.values.map((v) => ({ id: v.id, label: v.label, priceAdjustmentKobo: v.priceAdjustmentKobo, quantity: v.quantity, skuSuffix: v.skuSuffix, imageUrl: v.imageUrl })) })),
  });

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await resetDatabase(client);
    await client.query(`insert into auth.users (id, email) values ('${U.alice}', 'alice@x.com'), ('${U.bob}', 'bob@x.com')`);
    const a = await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Alice Store', 'alice_store', '0800', 'active') returning id`);
    const b = await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.bob}', 'Bob Store', 'bob_store', '0801', 'active') returning id`);
    alice = { userId: U.alice, businessId: a.rows[0].id };
    bob = { userId: U.bob, businessId: b.rows[0].id };
    bags = (await client.query(`insert into public.categories (name, slug) values ('Bags', 'bags') returning id`)).rows[0].id;
    await client.query(`grant select on all tables in schema public to anon, authenticated`);
    process.env.DATABASE_URL = url;
    repo = (await import('../src/modules/products/repository.js')).productsRepository;
  });

  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await client.end();
  });

  describe('drafts and constraints', () => {
    it('lets a draft have no category or price, but nothing live', async () => {
      await client.query(`insert into public.products (business_id, title, status) values ($1, 'Untitled draft', 'draft')`, [alice.businessId]);
      await expect(client.query(`insert into public.products (business_id, title, status) values ($1, 'No category', 'active')`, [alice.businessId])).rejects.toThrow(/products_publishable_chk/);
      await expect(client.query(`insert into public.products (business_id, category_id, title, status) values ($1, $2, 'No price', 'paused')`, [alice.businessId, bags])).rejects.toThrow(/products_publishable_chk/);
    });

    it('drafts never count toward the category', async () => {
      const before = await count();
      await mk({ categoryId: bags });
      expect(await count()).toBe(before);
    });
  });

  describe('whole-product save', () => {
    it('stores media, variations and stock, and reports the price range and readiness', async () => {
      const p = await mk({
        media: [{ kind: 'image', url: img('1') }, { kind: 'image', url: img('2') }],
        trackQuantity: true, stockQuantity: 10, lowStockThreshold: 3,
        variationGroups: [
          { name: 'Size', required: true, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: 5, skuSuffix: 'S', imageUrl: null }, { label: 'XL', priceAdjustmentKobo: 100_000, quantity: 3, skuSuffix: null, imageUrl: null }] },
          { name: 'Gift wrap', required: false, values: [{ label: 'Yes', priceAdjustmentKobo: 30_000, quantity: null, skuSuffix: null, imageUrl: null }] },
        ],
      });
      expect(p.coverUrl).toBe(img('1'));
      expect(p.media.map((m) => m.url)).toEqual([img('1'), img('2')]);
      expect(p.variationGroups.map((g) => g.name)).toEqual(['Size', 'Gift wrap']);
      // base 5,000.00 naira; Size is required (min +0), gift wrap optional: 5,000 to 5,000 + 1,000 + 300
      expect(p.priceRange).toEqual({ minKobo: 500_000, maxKobo: 630_000 });
      expect(p.publishIssues).toEqual([]);
      expect(p.stockQuantity).toBe(10);
      expect(p.lowStock).toBe(false);
      const m = await movements(p.id);
      expect(m).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'initial', delta: 10, quantity_after: 10, variation_label: null }),
        expect.objectContaining({ kind: 'initial', delta: 5, variation_label: 'S' }),
        expect.objectContaining({ kind: 'initial', delta: 3, variation_label: 'XL' }),
      ]));
    });

    it('cover follows the first image when photos are reordered or removed', async () => {
      const p = await mk({ media: [{ kind: 'image', url: img('a') }, { kind: 'image', url: img('b') }, { kind: 'video', url: img('v') }] });
      expect(p.coverUrl).toBe(img('a'));
      const reordered = await save(p.id, { media: [{ kind: 'image', url: img('b') }, { kind: 'image', url: img('a') }] });
      expect(reordered.coverUrl).toBe(img('b'));
      const dropped = await save(p.id, { media: [{ kind: 'image', url: img('a') }] });
      expect(dropped.coverUrl).toBe(img('a'));
      const none = await repo.update(alice, p.id, input({ media: [] }), 'Leather tote bag', () => undefined);
      expect(none.ok && none.product.coverUrl).toBeNull();
      expect(none.ok && none.orphans.sort()).toEqual([img('a')]);
    });

    it('keeps ids stable across saves and treats foreign ids as new rows', async () => {
      const mine = await mk({ variationGroups: [{ name: 'Size', required: false, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }] }] });
      const theirs = await mk({ variationGroups: [{ name: 'Colour', required: false, values: [{ label: 'Red', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }] }] }, bob);

      const again = await save(mine.id, asInput(mine));
      expect(again.variationGroups[0]!.id).toBe(mine.variationGroups[0]!.id);
      expect(again.variationGroups[0]!.values[0]!.id).toBe(mine.variationGroups[0]!.values[0]!.id);

      const hijack = asInput(mine);
      hijack.variationGroups = [{ id: theirs.variationGroups[0]!.id, name: 'Colour', required: false, values: [{ id: theirs.variationGroups[0]!.values[0]!.id, label: 'Blue', priceAdjustmentKobo: 5, quantity: null, skuSuffix: null, imageUrl: null }] }];
      const result = await save(mine.id, hijack);
      expect(result.variationGroups[0]!.id).not.toBe(theirs.variationGroups[0]!.id);
      const untouched = await repo.get(bob.businessId, theirs.id);
      expect(untouched!.variationGroups[0]!.values[0]).toMatchObject({ label: 'Red', priceAdjustmentKobo: 0 });
    });

    it('can swap two value labels in one save (deferred unique constraint)', async () => {
      const p = await mk({ variationGroups: [{ name: 'Size', required: false, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }, { label: 'M', priceAdjustmentKobo: 10, quantity: null, skuSuffix: null, imageUrl: null }] }] });
      const swap = asInput(p);
      swap.variationGroups[0]!.values[0]!.label = 'M';
      swap.variationGroups[0]!.values[1]!.label = 'S';
      const out = await save(p.id, swap);
      expect(out.variationGroups[0]!.values.map((v) => v.label)).toEqual(['M', 'S']);
    });

    it('rejects duplicate names the form missed, at the database', async () => {
      await expect(mk({ variationGroups: [{ name: 'Size', required: false, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }, { label: 's', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }] }] })).rejects.toThrow(/variation_values_label_uq/);
    });

    it('answers bad_category when the sub category belongs elsewhere', async () => {
      const other = (await client.query(`insert into public.categories (name, slug) values ('Shoes', 'shoes') returning id`)).rows[0].id;
      const sub = (await client.query(`insert into public.sub_categories (category_id, name, slug) values ($1, 'Boots', 'boots') returning id`, [other])).rows[0].id;
      const r = await repo.create(alice, input({ subCategoryId: sub }), 'x tote');
      expect(r).toMatchObject({ ok: false, reason: 'bad_category' });
      expect(await repo.categoryUsable(bags, sub)).toBe(false);
      expect(await repo.categoryUsable(other, sub)).toBe(true);
    });
  });

  describe('stock', () => {
    it('records kind and delta, flips sold_out at zero and back on restock, and flags low stock', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 10, lowStockThreshold: 3 });
      await repo.setStatus(alice.businessId, p.id, 'draft', 'active');
      const listed = await count();

      const down = await save(p.id, { trackQuantity: true, stockQuantity: 2, lowStockThreshold: 3 });
      expect(down.status).toBe('active');
      expect(down.lowStock).toBe(true);

      const zero = await save(p.id, { trackQuantity: true, stockQuantity: 0, lowStockThreshold: 3 });
      expect(zero.status).toBe('sold_out');
      expect(await count()).toBe(listed); // sold_out stays counted
      const up = await save(p.id, { trackQuantity: true, stockQuantity: 7, lowStockThreshold: 3 });
      expect(up.status).toBe('active');

      expect((await movements(p.id)).map((m) => [m.kind, m.delta, m.quantity_after])).toEqual([
        ['initial', 10, 10], ['adjustment', -8, 2], ['adjustment', -2, 0], ['restock', 7, 7],
      ]);
    });

    it('untracking an auto sold-out product reopens it; a hand-marked sold-out one stays', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 0 });
      await repo.setStatus(alice.businessId, p.id, 'draft', 'sold_out');
      expect((await save(p.id, { trackQuantity: false })).status).toBe('active');

      const q = await mk({ trackQuantity: true, stockQuantity: 4 });
      await repo.setStatus(alice.businessId, q.id, 'draft', 'active');
      await repo.setStatus(alice.businessId, q.id, 'active', 'sold_out');
      expect((await save(q.id, { trackQuantity: true, stockQuantity: 6 })).status).toBe('sold_out');
    });

    it('ignores stock numbers while a product is not tracked', async () => {
      const p = await mk({ trackQuantity: false, stockQuantity: 99 });
      expect(p.stockQuantity).toBeNull();
      expect(await movements(p.id)).toEqual([]);
    });

    it('refuses negative stock and unknown variation values', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 1 });
      await expect(client.query(`select public.set_stock($1, null, -1)`, [p.id])).rejects.toThrow(/negative/);
      await expect(client.query(`select public.set_stock($1, $2, 1)`, [p.id, p.id])).rejects.toThrow(/not found/);
    });

    it('movements cannot be edited', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 1 });
      await expect(client.query(`update public.inventory_movements set delta = 99 where product_id = $1`, [p.id])).rejects.toThrow(/insert-only/);
    });

    it('parallel stock writes serialise: the history always adds up to the final quantity', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 100 });
      const clients = await Promise.all(Array.from({ length: 8 }, async () => { const c = new pg.Client({ connectionString: url }); await c.connect(); return c; }));
      await Promise.all(clients.map((c, i) => c.query(`select public.set_stock($1, null, $2)`, [p.id, 10 + i * 10])));
      await Promise.all(clients.map((c) => c.end()));
      const finalQty = (await client.query('select stock_quantity from public.products where id = $1', [p.id])).rows[0].stock_quantity;
      const sum = (await client.query('select sum(delta)::int s from public.inventory_movements where product_id = $1', [p.id])).rows[0].s;
      expect(sum).toBe(finalQty);
    });
  });

  describe('publishing and counts', () => {
    it('product_count rises on publish and falls when paused or archived', async () => {
      const before = await count();
      const p = await mk({ media: [{ kind: 'image', url: img('c') }] });
      expect(await repo.setStatus(alice.businessId, p.id, 'draft', 'active')).toBe(true);
      expect(await count()).toBe(before + 1);
      expect(await repo.setStatus(alice.businessId, p.id, 'draft', 'paused')).toBe(false); // stale caller
      await repo.setStatus(alice.businessId, p.id, 'active', 'paused');
      expect(await count()).toBe(before);
      await repo.setStatus(alice.businessId, p.id, 'paused', 'active');
      await repo.setStatus(alice.businessId, p.id, 'active', 'archived');
      expect(await count()).toBe(before);
      expect((await repo.get(alice.businessId, p.id))!.publishedAt).not.toBeNull();
    });

    it('a seller cannot reach another seller\'s product', async () => {
      const p = await mk();
      expect(await repo.get(bob.businessId, p.id)).toBeNull();
      expect(await repo.setStatus(bob.businessId, p.id, 'draft', 'archived')).toBe(false);
      expect(await repo.remove(bob.businessId, p.id, ['draft'])).toBeNull();
      expect((await repo.update(bob, p.id, input(), 'x', () => undefined)).ok).toBe(false);
    });
  });

  describe('duplicate and delete', () => {
    it('shared photos survive until the last product using them is gone', async () => {
      const p = await mk({ media: [{ kind: 'image', url: img('shared') }] });
      const copy = await mk({ media: [{ kind: 'image', url: img('shared') }] });
      expect(await repo.unreferencedUrls([img('shared'), img('lonely')])).toEqual([img('lonely')]);
      const gone = await repo.remove(alice.businessId, p.id, ['draft']);
      expect(gone).toEqual([img('shared')]);
      expect(await repo.unreferencedUrls([img('shared')])).toEqual([]); // copy still uses it
      await repo.remove(alice.businessId, copy.id, ['draft']);
      expect(await repo.unreferencedUrls([img('shared')])).toEqual([img('shared')]);
    });

    it('delete only works for the allowed statuses and cascades everything', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 2, media: [{ kind: 'image', url: img('d') }], variationGroups: [{ name: 'Size', required: false, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: 1, skuSuffix: null, imageUrl: null }] }] });
      await repo.setStatus(alice.businessId, p.id, 'draft', 'active');
      expect(await repo.remove(alice.businessId, p.id, ['draft'])).toBeNull();
      await repo.setStatus(alice.businessId, p.id, 'active', 'archived');
      await repo.setStatus(alice.businessId, p.id, 'archived', 'draft');
      expect(await repo.remove(alice.businessId, p.id, ['draft'])).not.toBeNull();
      for (const t of ['product_media', 'variation_groups', 'inventory_movements']) {
        expect(Number((await client.query(`select count(*) n from public.${t} where product_id = $1`, [p.id])).rows[0].n)).toBe(0);
      }
    });
  });

  describe('list and counts', () => {
    it('filters by status, search and low stock, and pages without repeats', async () => {
      const own = (await client.query(`select count(*)::int n from public.products where business_id = $1`, [bob.businessId])).rows[0].n;
      const titles = ['Alpha lamp', 'Beta lamp', 'Gamma chair', 'Delta chair', 'Eps chair'];
      for (const t of titles) await mk({ title: t, trackQuantity: true, stockQuantity: t.startsWith('Alpha') ? 1 : 50, lowStockThreshold: 5 }, bob);
      const first = await repo.list(bob.businessId, { limit: 3 }, null);
      expect(first.rows).toHaveLength(3);
      expect(first.hasMore).toBe(own + titles.length > 3);

      const seen = new Set<string>();
      let cursor: { v: string; id: string } | null = null;
      for (let i = 0; i < 10; i++) {
        const page: Awaited<ReturnType<typeof repo.list>> = await repo.list(bob.businessId, { limit: 2 }, cursor);
        for (const r of page.rows) { expect(seen.has(r.id)).toBe(false); seen.add(r.id); }
        const last = page.rows.at(-1);
        if (!page.hasMore || !last) break;
        cursor = { v: last.cursorValue, id: last.id };
      }
      expect(seen.size).toBe(own + titles.length);

      expect((await repo.list(bob.businessId, { limit: 20, q: 'chair' }, null)).rows).toHaveLength(3);
      expect((await repo.list(bob.businessId, { limit: 20, q: '100%' }, null)).rows).toHaveLength(0);
      expect((await repo.list(bob.businessId, { limit: 20, status: 'draft' }, null)).rows.length).toBe(seen.size);

      const alpha = (await repo.list(bob.businessId, { limit: 20, q: 'alpha' }, null)).rows[0]!;
      await repo.setStatus(bob.businessId, alpha.id, 'draft', 'active');
      const low = await repo.list(bob.businessId, { limit: 20, lowStock: true }, null);
      expect(low.rows.map((r) => r.title)).toEqual(['Alpha lamp']);
      const counts = await repo.counts(bob.businessId);
      expect(counts).toMatchObject({ all: seen.size, active: 1, lowStock: 1 });
      expect(counts.draft).toBe(seen.size - 1);
    });

    it('shows the highest price once variations are applied', async () => {
      const p = await mk({ title: 'Priced tote', variationGroups: [{ name: 'Size', required: true, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }, { label: 'XL', priceAdjustmentKobo: 100_000, quantity: null, skuSuffix: null, imageUrl: null }] }] });
      const row = (await repo.list(alice.businessId, { limit: 50, q: 'priced tote' }, null)).rows.find((r) => r.id === p.id)!;
      expect([row.priceKobo, row.priceMaxKobo, row.variationCount]).toEqual([500_000, 600_000, 1]);
    });
  });

  describe('row level security', () => {
    it('media and variations are visible only while the product is', async () => {
      const p = await mk({ title: 'Visible tote', media: [{ kind: 'image', url: img('rls') }], variationGroups: [{ name: 'Size', required: false, values: [{ label: 'S', priceAdjustmentKobo: 0, quantity: null, skuSuffix: null, imageUrl: null }] }] });
      const media = () => client.query('select 1 from public.product_media where product_id = $1', [p.id]);
      const groups = () => client.query('select 1 from public.variation_groups where product_id = $1', [p.id]);
      const values = () => client.query('select 1 from public.variation_values v join public.variation_groups g on g.id = v.group_id where g.product_id = $1', [p.id]);

      for (const read of [media, groups, values]) {
        expect((await asRole(client, null, read)).rowCount).toBe(0);
        expect((await asRole(client, U.bob, read)).rowCount).toBe(0);
        expect((await asRole(client, U.alice, read)).rowCount).toBe(1);
      }
      await repo.setStatus(alice.businessId, p.id, 'draft', 'active');
      for (const read of [media, groups, values]) {
        expect((await asRole(client, null, read)).rowCount).toBe(1);
        expect((await asRole(client, U.bob, read)).rowCount).toBe(1);
      }
    });

    it('nobody can write through the API roles', async () => {
      const p = await mk();
      await expect(asRole(client, U.alice, () => client.query(`insert into public.product_media (product_id, url) values ($1, 'https://x.example/a.webp')`, [p.id]))).rejects.toThrow();
      await expect(asRole(client, U.alice, () => client.query(`select public.set_stock($1, null, 5)`, [p.id]))).rejects.toThrow(/permission denied/);
    });

    it('inventory history is private to its owner', async () => {
      const p = await mk({ trackQuantity: true, stockQuantity: 3 });
      const read = () => client.query('select 1 from public.inventory_movements where product_id = $1', [p.id]);
      expect((await asRole(client, U.alice, read)).rowCount).toBe(1);
      expect((await asRole(client, U.bob, read)).rowCount).toBe(0);
      expect((await asRole(client, null, read)).rowCount).toBe(0);
    });
  });
});
