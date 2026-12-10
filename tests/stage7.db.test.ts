/** Database tests for Stage 7: low-stock alerts fire once per crossing, seller storefront queries, dashboard analytics, bulk stock edits. Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const U = { alice: 'dddddddd-0000-4000-8000-000000000002', bob: 'dddddddd-0000-4000-8000-000000000003' };

describe.skipIf(!url)('stage 7 database', () => {
  let c: pg.Client;
  let pool: pg.Pool;
  let alice: string;
  let bob: string;
  let cat: string;
  let n = 0;

  const product = async (biz: string, stock: number | null, threshold: number | null, status = 'active') =>
    (await c.query(
      `insert into public.products (business_id, category_id, title, price_kobo, status, track_quantity, stock_quantity, low_stock_threshold)
       values ($1, $2, $3, 50000, $4, $5, $6, $7) returning id`,
      [biz, cat, `Item ${++n}`, status, stock !== null, stock, threshold],
    )).rows[0].id as string;
  const setStock = (p: string, q: number, v: string | null = null) => c.query('select public.set_stock($1, $2, $3)', [p, v, q]);
  const alerts = async (p: string, open?: boolean) =>
    (await c.query(`select id, variation_value_id, quantity_at_alert, threshold, resolved_at from public.low_stock_alerts where product_id = $1 ${open === undefined ? '' : open ? 'and resolved_at is null' : 'and resolved_at is not null'} order by created_at, id`, [p])).rows;

  /** A paid order with one line, posted to the ledger. Inserted directly: the checkout flow has its own tests. */
  const sale = async (biz: string, productId: string, qty: number, unit: number, fee: number, over: { status?: string; paidDaysAgo?: number; title?: string } = {}) => {
    n += 1;
    const total = qty * unit;
    const pay = (await c.query(`insert into public.payments (reference, purpose, status, amount_kobo, email, paid_at) values ($1, 'upload_fee', 'paid', $2, 'b@x.com', now()) returning id`, [`ref_s7_${n}_${randomUUID().slice(0, 8)}`, total])).rows[0].id as string;
    const co = (await c.query(
      `insert into public.checkouts (payment_id, status, contact_name, contact_email, contact_phone, delivery_address, delivery_city, delivery_state, subtotal_kobo, total_kobo, paid_at)
       values ($1, 'paid', 'Buyer', 'b@x.com', '08000000000', '12 Test Street', 'Awka', 'Anambra', $2, $2, now()) returning id`, [pay, total])).rows[0].id as string;
    const id = (await c.query(
      `insert into public.orders (order_number, checkout_id, business_id, buyer_email, status, subtotal_kobo, total_kobo, platform_fee_kobo, paid_at)
       values ($1, $2, $3, 'b@x.com', $4, $5, $5, $6, now() - make_interval(days => $7)) returning id`,
      [`QVX-S7${n}${Math.random().toString(36).slice(2, 6)}`, co, biz, over.status ?? 'paid', total, fee, over.paidDaysAgo ?? 0],
    )).rows[0].id as string;
    await c.query(`insert into public.order_items (order_id, product_id, title, quantity, base_price_kobo, unit_price_kobo, line_total_kobo) values ($1, $2, $3, $4, $5, $5, $6)`, [id, productId, over.title ?? 'Sold item', qty, unit, total]);
    await c.query('select public.post_order_sale($1)', [id]);
    return id;
  };

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    pool = new pg.Pool({ connectionString: url, max: 8 });
    await resetDatabase(c);
    await c.query(`insert into auth.users (id, email) values ('${U.alice}', 'alice@x.com'), ('${U.bob}', 'bob@x.com')`);
    alice = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Alice Store', 'alice_store', '0800', 'active') returning id`)).rows[0].id;
    bob = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.bob}', 'Bob Store', 'bob_store', '0801', 'active') returning id`)).rows[0].id;
    cat = (await c.query(`insert into public.categories (name, slug) values ('Bags', 'bags') returning id`)).rows[0].id;
    process.env.DATABASE_URL = url;
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await pool.end();
    await c.end();
  });

  describe('low-stock alerts', () => {
    it('opens one alert when stock crosses the threshold, and further sales add none', async () => {
      const p = await product(alice, 10, 3);
      expect(await alerts(p)).toHaveLength(0);
      await setStock(p, 4);
      expect(await alerts(p)).toHaveLength(0);
      await setStock(p, 3);
      await setStock(p, 2);
      await setStock(p, 1);
      await setStock(p, 0);
      const open = await alerts(p, true);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ quantity_at_alert: 3, threshold: 3, variation_value_id: null });
    });

    it('restocking above the threshold closes it, and the next drop is a new crossing', async () => {
      const p = await product(alice, 10, 3);
      await setStock(p, 2);
      await setStock(p, 20);
      expect(await alerts(p, true)).toHaveLength(0);
      expect(await alerts(p, false)).toHaveLength(1);
      await setStock(p, 1);
      expect(await alerts(p, true)).toHaveLength(1);
      expect(await alerts(p)).toHaveLength(2);
    });

    it('a threshold of 0 alerts only when the product sells out', async () => {
      const p = await product(alice, 5, 0);
      await setStock(p, 1);
      expect(await alerts(p)).toHaveLength(0);
      await setStock(p, 0);
      expect(await alerts(p, true)).toHaveLength(1);
    });

    it('two sales landing together still make a single alert', async () => {
      const p = await product(alice, 6, 5);
      await Promise.all(Array.from({ length: 4 }, (_, i) => pool.query('select public.set_stock($1, null, $2)', [p, 5 - i])));
      expect(await alerts(p, true)).toHaveLength(1);
      const racers = await Promise.all(Array.from({ length: 6 }, () => pool.query('select public.refresh_low_stock($1)', [p])));
      expect(racers).toHaveLength(6);
      expect(await alerts(p)).toHaveLength(1);
    });

    it('tracks each option that has its own count', async () => {
      const p = await product(alice, 100, 2);
      const g = (await c.query(`insert into public.variation_groups (product_id, name) values ($1, 'Size') returning id`, [p])).rows[0].id as string;
      const small = (await c.query(`insert into public.variation_values (group_id, label, quantity) values ($1, 'Small', 9) returning id`, [g])).rows[0].id as string;
      const large = (await c.query(`insert into public.variation_values (group_id, label, quantity) values ($1, 'Large', 9) returning id`, [g])).rows[0].id as string;
      expect(await alerts(p)).toHaveLength(0);
      await setStock(p, 2, small);
      await setStock(p, 1, small);
      const open = await alerts(p, true);
      expect(open).toHaveLength(1);
      expect(open[0].variation_value_id).toBe(small);
      await setStock(p, 0, large);
      expect(await alerts(p, true)).toHaveLength(2);
      await setStock(p, 50, small);
      expect((await alerts(p, true)).map((a) => a.variation_value_id)).toEqual([large]);
    });

    it('closes when tracking is turned off or the product is archived, and ignores drafts until published', async () => {
      const p = await product(alice, 1, 3);
      expect(await alerts(p, true)).toHaveLength(1);
      await c.query('update public.products set track_quantity = false where id = $1', [p]);
      expect(await alerts(p, true)).toHaveLength(0);
      await c.query('update public.products set track_quantity = true where id = $1', [p]);
      expect(await alerts(p, true)).toHaveLength(1);
      await c.query(`update public.products set status = 'archived' where id = $1`, [p]);
      expect(await alerts(p, true)).toHaveLength(0);

      const d = await product(alice, 1, 3, 'draft');
      expect(await alerts(d)).toHaveLength(0);
      await c.query(`update public.products set status = 'active' where id = $1`, [d]);
      expect(await alerts(d, true)).toHaveLength(1);
    });

    it('raising the threshold above the stock opens an alert, lowering it closes it', async () => {
      const p = await product(alice, 8, 3);
      await c.query('update public.products set low_stock_threshold = 10 where id = $1', [p]);
      expect(await alerts(p, true)).toHaveLength(1);
      await c.query('update public.products set low_stock_threshold = 2 where id = $1', [p]);
      expect(await alerts(p, true)).toHaveLength(0);
    });

    it('a sale through the real checkout functions raises it too', async () => {
      const p = await product(alice, 4, 3);
      const pay = (await c.query(`insert into public.payments (reference, purpose, status, amount_kobo, email) values ($1, 'upload_fee', 'pending', 100000, 'b@x.com') returning id`, [`ref_chk_${randomUUID()}`])).rows[0].id as string;
      const co = (await c.query(
        `insert into public.checkouts (payment_id, status, contact_name, contact_email, contact_phone, delivery_address, delivery_city, delivery_state, subtotal_kobo, total_kobo)
         values ($1, 'pending', 'Buyer', 'b@x.com', '08000000000', '12 Test Street', 'Awka', 'Anambra', 100000, 100000) returning id`, [pay])).rows[0].id as string;
      await c.query(`select public.reserve_stock($1, $2::jsonb, 15)`, [co, JSON.stringify([{ productId: p, quantity: 2, valueIds: [] }])]);
      expect(await alerts(p)).toHaveLength(0); // holding is not selling
      await c.query('select public.settle_stock($1)', [co]);
      expect(await alerts(p, true)).toHaveLength(1);
    });

    it('claim hands each alert to exactly one sender, once', async () => {
      await c.query('truncate public.low_stock_alerts');
      await product(alice, 1, 3);
      await product(alice, 0, 3);
      await product(bob, 2, 3);
      expect((await c.query('select id from public.claim_low_stock_alerts(2)')).rows).toHaveLength(2);
      const rest = (await c.query('select id from public.claim_low_stock_alerts(10)')).rows;
      expect(rest).toHaveLength(1);
      expect((await c.query('select id from public.claim_low_stock_alerts(10)')).rows).toHaveLength(0);
    });

    it('two workers claiming at the same time never share an alert', async () => {
      await c.query('truncate public.low_stock_alerts');
      for (let i = 0; i < 8; i++) await product(alice, 0, 3);
      const results = await Promise.all(Array.from({ length: 4 }, () => pool.query('select id from public.claim_low_stock_alerts(3)')));
      const ids = results.flatMap((r) => r.rows.map((x) => x.id as string));
      expect(ids).toHaveLength(8);
      expect(new Set(ids).size).toBe(8);
    });

    it('the owner reads their own alerts under RLS and nobody else does', async () => {
      await c.query('truncate public.low_stock_alerts');
      await product(alice, 0, 3);
      const read = async (id: string) => {
        await c.query('begin');
        try {
          await c.query('set local role authenticated');
          await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [id]);
          return (await c.query('select id from public.low_stock_alerts')).rows.length;
        } finally {
          await c.query('rollback');
        }
      };
      expect(await read(U.alice)).toBe(1);
      expect(await read(U.bob)).toBe(0);
    });
  });

  describe('seller storefront', () => {
    it('lists only that seller\'s live products, 20 per page, newest first, with no repeats across pages', async () => {
      const carol = (await c.query(`insert into auth.users (id, email) values ('dddddddd-0000-4000-8000-000000000009', 'carol@x.com') returning id`)).rows[0].id as string;
      const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Carol Shop', 'carol_shop', '0802', 'active') returning id`, [carol])).rows[0].id as string;
      for (let i = 0; i < 45; i++) await product(biz, null, null);
      await product(biz, null, null, 'draft');
      await product(bob, null, null);
      const { sellersService } = await import('../src/modules/sellers/service.js');
      const seen: string[] = [];
      let cursor: string | undefined;
      const sizes: number[] = [];
      do {
        const page = await sellersService.products('carol_shop', { sort: 'new', limit: 20, ...(cursor ? { cursor } : {}) });
        sizes.push(page.items.length);
        seen.push(...page.items.map((i) => i.id));
        expect(page.items.every((i) => i.seller.username === 'carol_shop')).toBe(true);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(sizes).toEqual([20, 20, 5]);
      expect(new Set(seen).size).toBe(45);
      const profile = await sellersService.profile('carol_shop');
      expect(profile).toMatchObject({ storeName: 'Carol Shop', active: true, productCount: 45, rating: null });
    });

    it('a banned store is a 404, an unknown one too, and pending stores still have a page', async () => {
      const { sellersService } = await import('../src/modules/sellers/service.js');
      await c.query(`update public.businesses set status = 'banned' where id = $1`, [bob]);
      await expect(sellersService.profile('bob_store')).rejects.toMatchObject({ statusCode: 404 });
      await expect(sellersService.products('bob_store', { sort: 'new', limit: 20 })).rejects.toMatchObject({ statusCode: 404 });
      await expect(sellersService.profile('nobody_here')).rejects.toMatchObject({ statusCode: 404 });
      await c.query(`update public.businesses set status = 'pending' where id = $1`, [bob]);
      expect(await sellersService.profile('bob_store')).toMatchObject({ active: false, productCount: expect.any(Number) });
      await c.query(`update public.businesses set status = 'active' where id = $1`, [bob]);
    });
  });

  describe('dashboard analytics', () => {
    it('adds up to the ledger: totals, zero filled days, fees, refunds, previous period', async () => {
      const biz = (await c.query(`insert into auth.users (id, email) values ('dddddddd-0000-4000-8000-000000000010', 'dave@x.com')`), (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('dddddddd-0000-4000-8000-000000000010', 'Dave', 'dave_store', '0803', 'active') returning id`)).rows[0].id as string);
      const p1 = await product(biz, null, null);
      const p2 = await product(biz, null, null);
      await sale(biz, p1, 2, 50_000, 5_000, { title: 'Bag' }); // today: 100,000 gross, 5,000 fee
      await sale(biz, p2, 1, 30_000, 3_000, { title: 'Shoe', paidDaysAgo: 2 });
      await sale(biz, p1, 1, 50_000, 2_500, { paidDaysAgo: 40, title: 'Bag' }); // only in the previous period of a 30 day range? 40 days ago is outside both (prev = days 30..59 ago, so inside previous)
      await sale(biz, p2, 3, 10_000, 1_000, { status: 'cancelled', title: 'Cancelled' }); // never counts as items or orders by status, but the ledger posted it before
      const { analyticsService } = await import('../src/modules/analytics/service.js');
      const o = await analyticsService.overview(biz, {});
      expect(o.range.days).toBe(30);
      expect(o.series).toHaveLength(30);
      const money = o.series.reduce((s, d) => s + d.grossKobo, 0);
      expect(money).toBe(o.totals.grossKobo);
      expect(o.totals.netKobo).toBe(o.totals.grossKobo - o.totals.feesKobo - o.totals.refundsKobo);
      expect(o.totals.orders).toBe(3); // the ledger holds the cancelled order's sale too until its refund posts (Stage 6 behaviour)
      expect(o.series.filter((d) => d.orders > 0)).toHaveLength(2);
      expect(o.previous.orders).toBe(1);
      expect(o.previous.grossKobo).toBe(50_000);
      expect(o.topProducts[0]).toMatchObject({ title: 'Bag', units: 2, revenueKobo: 100_000 });
      expect(o.topProducts.some((t) => t.title === 'Cancelled')).toBe(false);
      expect(o.categories).toEqual([{ name: 'Bags', revenueKobo: 130_000, share: 1 }]);
      expect(o.orderStatus.find((s) => s.status === 'paid')?.count).toBe(2);
    });

    it('a refund lowers net and the fee on it comes back', async () => {
      const dave = (await c.query(`select id from public.businesses where username = 'dave_store'`)).rows[0].id as string;
      const p = await product(dave, null, null);
      const order = await sale(dave, p, 1, 100_000, 10_000);
      const { analyticsService } = await import('../src/modules/analytics/service.js');
      const before = await analyticsService.overview(dave, {});
      const rid = (await c.query(`insert into public.refund_requests (order_id, reason, items, amount_kobo, status, refunded_at) values ($1, 'broken item', '[{"orderItemId":"x","quantity":1}]', 100000, 'refunded', now()) returning id`, [order])).rows[0].id as string;
      await c.query('select public.post_order_refund($1)', [rid]);
      const after = await analyticsService.overview(dave, {});
      expect(after.totals.refundsKobo - before.totals.refundsKobo).toBe(100_000);
      expect(before.totals.feesKobo - after.totals.feesKobo).toBe(10_000);
      expect(after.totals.netKobo).toBe(after.totals.grossKobo - after.totals.feesKobo - after.totals.refundsKobo);
    });

    it('never mixes sellers', async () => {
      const { analyticsService } = await import('../src/modules/analytics/service.js');
      const o = await analyticsService.overview(bob, {});
      expect(o.totals).toMatchObject({ grossKobo: 0, orders: 0, itemsSold: 0, averageOrderKobo: 0 });
      expect(o.topProducts).toEqual([]);
      expect(o.categories).toEqual([]);
    });
  });

  describe('bulk stock edit', () => {
    const seller = () => ({ userId: U.alice, businessId: alice });

    it('sets stock for several products at once, writes the right movement kinds and opens alerts', async () => {
      const { inventoryService } = await import('../src/modules/inventory/service.js');
      const a = await product(alice, 10, 3);
      const b = await product(alice, 2, 3);
      const r = await inventoryService.setStock(seller(), [{ productId: a, quantity: 2 }, { productId: b, quantity: 40, note: 'Delivery from supplier' }]);
      expect(r.changed).toBe(2);
      const kinds = (await c.query(`select product_id, kind::text as kind, delta from public.inventory_movements where product_id = any($1::uuid[]) order by created_at`, [[a, b]])).rows;
      expect(kinds.find((k) => k.product_id === a)).toMatchObject({ kind: 'adjustment', delta: -8 });
      expect(kinds.find((k) => k.product_id === b)).toMatchObject({ kind: 'restock', delta: 38 });
      expect(await alerts(a, true)).toHaveLength(1);
      expect(await alerts(b, true)).toHaveLength(0);
    });

    it('is all or nothing, refuses another seller\'s product and untracked ones, and skips unchanged rows', async () => {
      const { inventoryService } = await import('../src/modules/inventory/service.js');
      const mine = await product(alice, 5, 1);
      const theirs = await product(bob, 5, 1);
      const loose = await product(alice, null, null);
      await expect(inventoryService.setStock(seller(), [{ productId: mine, quantity: 9 }, { productId: theirs, quantity: 9 }])).rejects.toMatchObject({ statusCode: 404 });
      expect((await c.query('select stock_quantity from public.products where id = $1', [mine])).rows[0].stock_quantity).toBe(5);
      await expect(inventoryService.setStock(seller(), [{ productId: loose, quantity: 9 }])).rejects.toMatchObject({ code: 'NOT_TRACKED' });
      expect((await inventoryService.setStock(seller(), [{ productId: mine, quantity: 5 }])).changed).toBe(0);
      await expect(inventoryService.setStock(seller(), [{ productId: mine, quantity: 1 }, { productId: mine, quantity: 2 }])).rejects.toMatchObject({ statusCode: 400 });
    });

    it('edits an option\'s count and refuses an option that has none', async () => {
      const { inventoryService } = await import('../src/modules/inventory/service.js');
      const p = await product(alice, 50, 2);
      const g = (await c.query(`insert into public.variation_groups (product_id, name) values ($1, 'Colour') returning id`, [p])).rows[0].id as string;
      const counted = (await c.query(`insert into public.variation_values (group_id, label, quantity) values ($1, 'Red', 7) returning id`, [g])).rows[0].id as string;
      const loose = (await c.query(`insert into public.variation_values (group_id, label) values ($1, 'Blue') returning id`, [g])).rows[0].id as string;
      await inventoryService.setStock(seller(), [{ productId: p, variationValueId: counted, quantity: 1 }]);
      expect((await c.query('select quantity from public.variation_values where id = $1', [counted])).rows[0].quantity).toBe(1);
      await expect(inventoryService.setStock(seller(), [{ productId: p, variationValueId: loose, quantity: 5 }])).rejects.toMatchObject({ code: 'OPTION_NOT_COUNTED' });
    });

    it('lists the shelf by tab, with counts, held units, options and history', async () => {
      const { inventoryService } = await import('../src/modules/inventory/service.js');
      await c.query(`delete from public.products where business_id = $1`, [alice]);
      const low = await product(alice, 1, 3);
      const fine = await product(alice, 50, 3);
      const out = await product(alice, 0, 3);
      const free = await product(alice, null, null);
      await product(alice, 5, 3, 'draft');
      const all = await inventoryService.list(seller(), { filter: 'all', limit: 20 });
      expect(all.counts).toEqual({ all: 4, low: 2, out: 1, untracked: 1 });
      expect(all.items.map((i) => i.id).sort()).toEqual([low, fine, out, free].sort());
      expect((await inventoryService.list(seller(), { filter: 'low', limit: 20 })).items.map((i) => i.id).sort()).toEqual([low, out].sort());
      expect((await inventoryService.list(seller(), { filter: 'out', limit: 20 })).items.map((i) => i.id)).toEqual([out]);
      expect((await inventoryService.list(seller(), { filter: 'untracked', limit: 20 })).items.map((i) => i.id)).toEqual([free]);
      const first = await inventoryService.list(seller(), { filter: 'all', limit: 3 });
      expect(first.nextCursor).not.toBeNull();
      const second = await inventoryService.list(seller(), { filter: 'all', limit: 3, cursor: first.nextCursor! });
      expect(second.items).toHaveLength(1);
      expect((await inventoryService.alerts(seller())).items).toHaveLength(2);
      await inventoryService.setStock(seller(), [{ productId: fine, quantity: 20 }, { productId: fine, variationValueId: null, quantity: 20 }].slice(0, 1));
      const hist = await inventoryService.movements(seller(), fine, { limit: 20 });
      expect(hist.items[0]).toMatchObject({ kind: 'adjustment', delta: -30, quantityAfter: 20 });
      await expect(inventoryService.movements({ userId: U.bob, businessId: bob }, fine, { limit: 20 })).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
