/** Database tests for Stage 5: no overselling under concurrency, per-seller split, hold expiry, settle, refund claims, webhook dedupe. Needs TEST_DATABASE_URL (it DROPS schemas). */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { checkoutRepository, readOutOfStock as readOutOfStockFn } from '../src/modules/checkout/repository.js';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const U = { alice: 'bbbbbbbb-0000-4000-8000-000000000002', bob: 'bbbbbbbb-0000-4000-8000-000000000003', carol: 'bbbbbbbb-0000-4000-8000-000000000004' };
const contact = { name: 'Buyer One', email: 'buyer@x.com', phone: '08012345678' };
const delivery = { address: '12 Test Street', city: 'Awka', state: 'Anambra' };

describe.skipIf(!url)('stage 5 database', () => {
  let client: pg.Client;
  let aliceBiz: string;
  let bobBiz: string;
  let cat: string;
  let n = 0;

  let checkout: typeof checkoutRepository;
  let readOutOfStock: typeof readOutOfStockFn;

  const product = async (biz: string, price: number, stock: number | null) =>
    (await client.query(
      `insert into public.products (business_id, category_id, title, price_kobo, status, track_quantity, stock_quantity) values ($1, $2, 'Item ${++n}', $3, 'active', $4, $5) returning id`,
      [biz, cat, price, stock !== null, stock],
    )).rows[0].id as string;
  const stockOf = async (id: string) => (await client.query('select stock_quantity, status::text as status from public.products where id = $1', [id])).rows[0];
  const start = (lines: Array<{ productId: string; quantity: number }>, over: Partial<{ buyerId: string | null; minutes: number }> = {}) => {
    n += 1;
    return checkout.create({
      reference: `ord_test_${n}_${Math.random().toString(36).slice(2, 10)}`, idempotencyKey: `key-${n}-${Math.random().toString(36).slice(2, 10)}`,
      buyerId: over.buyerId ?? null, buyerEmail: contact.email, buyerBusinessId: null, contact, delivery,
      lines: lines.map((l) => ({ ...l, valueIds: [] })), fees: { feePercentBps: 500, feeFlatKobo: 0 }, reservationMinutes: over.minutes ?? 15, minimumKobo: 10_000,
    });
  };
  const pay = async (checkoutId: string) => {
    const ref = (await client.query('select p.reference from public.checkouts c join public.payments p on p.id = c.payment_id where c.id = $1', [checkoutId])).rows[0].reference;
    const { paymentsRepository } = await import('../src/modules/payments/repository.js');
    await paymentsRepository.settle(ref, 'success');
    return checkout.fulfil(checkoutId);
  };

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await resetDatabase(client);
    await client.query(`insert into auth.users (id, email) values ('${U.alice}', 'alice@x.com'), ('${U.bob}', 'bob@x.com'), ('${U.carol}', 'carol@x.com')`);
    aliceBiz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Alice Store', 'alice_store', '0800', 'active') returning id`)).rows[0].id;
    bobBiz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.bob}', 'Bob Store', 'bob_store', '0801', 'active') returning id`)).rows[0].id;
    cat = (await client.query(`insert into public.categories (name, slug) values ('Bags', 'bags') returning id`)).rows[0].id;
    process.env.DATABASE_URL = url;
    const mod = await import('../src/modules/checkout/repository.js');
    checkout = mod.checkoutRepository;
    readOutOfStock = mod.readOutOfStock;
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await client.end();
  });

  it('never oversells: 8 buyers race for 3 units, exactly 3 win and stock ends at 0', async () => {
    const p = await product(aliceBiz, 50_000, 3);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => start([{ productId: p, quantity: 1 }])));
    // Buyers who arrive after the shelf is held are told the line is sold out ('changed'); the reserve_stock guard (OUT_OF_STOCK) is the backstop.
    const won = results.flatMap((r) => (r.status === 'fulfilled' && r.value.ok ? [r.value] : []));
    const turnedAway = results.filter((r) => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value.ok));
    expect(won).toHaveLength(3);
    expect(turnedAway).toHaveLength(5);
    expect(results.filter((r) => r.status === 'rejected').every((r) => readOutOfStock((r as PromiseRejectedResult).reason))).toBe(true);

    for (const w of won) if (w.ok) expect(await pay(w.checkoutId)).toBe('paid');
    expect(await stockOf(p)).toMatchObject({ stock_quantity: 0, status: 'sold_out' });
    const sold = await client.query(`select coalesce(sum(quantity), 0)::int as n from public.stock_reservations where product_id = $1 and status = 'converted'`, [p]);
    expect(sold.rows[0].n).toBe(3);
  });

  it('one payment, one order per seller, totals add up, stock deducted only on payment', async () => {
    const a = await product(aliceBiz, 60_000, 5);
    const b = await product(bobBiz, 25_000, 5);
    const r = await start([{ productId: a, quantity: 2 }, { productId: b, quantity: 1 }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.orders).toHaveLength(2);
    expect(r.totalKobo).toBe(145_000); // absorb mode: buyer pays goods only
    expect((await stockOf(a)).stock_quantity).toBe(5); // held, not yet deducted

    const orders = (await client.query('select business_id, subtotal_kobo::int as sub, total_kobo::int as total, platform_fee_kobo::int as fee, status::text as status from public.orders where checkout_id = $1 order by subtotal_kobo desc', [r.checkoutId])).rows;
    expect(orders.map((o) => o.sub)).toEqual([120_000, 25_000]);
    expect(orders.map((o) => o.fee)).toEqual([6_000, 1_250]);
    expect(orders.every((o) => o.status === 'pending_payment')).toBe(true);

    expect(await pay(r.checkoutId)).toBe('paid');
    expect(await pay(r.checkoutId)).toBe('already'); // webhook and verify racing is harmless
    expect((await stockOf(a)).stock_quantity).toBe(3);
    expect((await stockOf(b)).stock_quantity).toBe(4);
    const after = await client.query(`select status::text as status from public.orders where checkout_id = $1`, [r.checkoutId]);
    expect(after.rows.every((o) => o.status === 'paid')).toBe(true);
  });

  it('a hold that ran out frees the stock; paying late with nothing left is reported, not oversold', async () => {
    const p = await product(aliceBiz, 50_000, 1);
    const first = await start([{ productId: p, quantity: 1 }]);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((await start([{ productId: p, quantity: 1 }])).ok).toBe(false); // held by the first buyer

    await client.query(`update public.stock_reservations set expires_at = now() - interval '1 minute' where checkout_id = $1`, [first.checkoutId]);
    await client.query('select public.expire_reservations()');
    const second = await start([{ productId: p, quantity: 1 }]);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(await pay(second.checkoutId)).toBe('paid');
    expect(await pay(first.checkoutId)).toBe('out_of_stock'); // the first buyer paid after the hold lapsed and the unit was gone
    expect((await stockOf(p)).stock_quantity).toBe(0);
  });

  it('the SQL guard alone refuses to hold more than exists (pricing pre-check bypassed)', async () => {
    const p = await product(aliceBiz, 50_000, 2);
    const mkRow = async () => {
      const pay = (await client.query(`insert into public.payments (reference, purpose, amount_kobo, email) values ($1, 'order', 50000, 'b@x.com') returning id`, [`ord_raw_${++n}_${Math.random().toString(36).slice(2, 8)}`])).rows[0].id;
      return (await client.query(
        `insert into public.checkouts (payment_id, contact_name, contact_email, contact_phone, delivery_address, delivery_city, delivery_state, subtotal_kobo, total_kobo)
         values ($1, 'Raw Buyer', 'b@x.com', '08012345678', '1 Raw Street', 'Awka', 'Anambra', 50000, 50000) returning id`, [pay])).rows[0].id as string;
    };
    const lines = JSON.stringify([{ productId: p, quantity: 1, valueIds: [] }]);
    const ids = await Promise.all([mkRow(), mkRow(), mkRow(), mkRow()]);
    const out = await Promise.allSettled(ids.map(async (id) => {
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      try { await c.query('select public.reserve_stock($1, $2::jsonb, 15)', [id, lines]); } finally { await c.end(); }
    }));
    expect(out.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(out.filter((r) => r.status === 'rejected').every((r) => /out_of_stock/.test(String((r as PromiseRejectedResult).reason)))).toBe(true);
  });

  it('cancelling releases the hold at once', async () => {
    const p = await product(aliceBiz, 50_000, 1);
    const r = await start([{ productId: p, quantity: 1 }]);
    if (!r.ok) throw new Error('expected ok');
    expect(await checkout.cancel(r.checkoutId, 'payment_failed')).toBe(true);
    expect(await checkout.cancel(r.checkoutId, 'payment_failed')).toBe(false);
    expect((await start([{ productId: p, quantity: 1 }])).ok).toBe(true);
  });

  it('refuses a cart under the Paystack minimum', async () => {
    const p = await product(aliceBiz, 5_000, 5);
    expect(await start([{ productId: p, quantity: 1 }])).toMatchObject({ ok: false, reason: 'below_minimum' });
  });

  describe('refund claims', () => {
    it('two requests cannot claim the same unit, and a rejected one gives it back', async () => {
      const { refundsRepository } = await import('../src/modules/refunds/repository.js');
      const p = await product(aliceBiz, 40_000, 5);
      const r = await start([{ productId: p, quantity: 2 }]);
      if (!r.ok) throw new Error('expected ok');
      await pay(r.checkoutId);
      const orderId = r.orders[0]!.id;
      const item = (await client.query('select id from public.order_items where order_id = $1', [orderId])).rows[0].id as string;
      const ask = (qty: number) => refundsRepository.create({ orderId, source: 'buyer', requestedBy: null, requesterEmail: contact.email, reason: 'Arrived broken', photos: [], selection: [{ orderItemId: item, quantity: qty }], windowDays: 7 });

      const [x, y] = await Promise.all([ask(2), ask(2)]);
      expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1); // the order row lock queues them, the second sees the first's claim
      const winner = x.ok ? x : y;
      if (!winner.ok) throw new Error('expected a winner');
      expect(winner.amountKobo).toBe(80_000);

      const prev = await refundsRepository.transition(winner.id, ['requested'], 'rejected', { decide: true, decidedBy: U.alice, decidedRole: 'seller', decisionNote: 'No' }, { kind: 'refund_rejected', message: 'no', actorId: U.alice, actorRole: 'seller' });
      expect(prev).toBe('requested');
      expect(await refundsRepository.transition(winner.id, ['requested'], 'rejected', {}, { kind: 'refund_rejected', message: 'again', actorId: null, actorRole: 'seller' })).toBeNull();
      expect((await ask(1)).ok).toBe(true);
    });

    it('a window that has closed refuses the buyer, but not the admin', async () => {
      const { refundsRepository } = await import('../src/modules/refunds/repository.js');
      const p = await product(aliceBiz, 40_000, 5);
      const r = await start([{ productId: p, quantity: 1 }]);
      if (!r.ok) throw new Error('expected ok');
      await pay(r.checkoutId);
      const orderId = r.orders[0]!.id;
      await client.query(`update public.orders set paid_at = now() - interval '30 days' where id = $1`, [orderId]);
      const base = { orderId, requestedBy: null, requesterEmail: contact.email, reason: 'Changed my mind', photos: [], selection: 'all' as const };
      expect(await refundsRepository.create({ ...base, source: 'buyer', windowDays: 7 })).toMatchObject({ ok: false, code: 'REFUND_WINDOW_CLOSED' });
      expect((await refundsRepository.create({ ...base, source: 'admin', windowDays: null })).ok).toBe(true);
    });
  });

  it('a repeated webhook body is stored once', async () => {
    const { webhooksRepository } = await import('../src/modules/webhooks/repository.js');
    const id = 'a'.repeat(64);
    expect(await webhooksRepository.store(id, 'charge.success', 'ord_x', { event: 'charge.success', data: {} })).toBeTruthy();
    expect(await webhooksRepository.store(id, 'charge.success', 'ord_x', { event: 'charge.success', data: {} })).toBeNull();
  });

  it('delivered orders complete after the window, unless a refund is open', async () => {
    const { ordersRepository } = await import('../src/modules/orders/repository.js');
    const p = await product(aliceBiz, 40_000, 9);
    const mk = async () => {
      const r = await start([{ productId: p, quantity: 1 }]);
      if (!r.ok) throw new Error('expected ok');
      await pay(r.checkoutId);
      const id = r.orders[0]!.id;
      await client.query(`update public.orders set status = 'delivered', delivered_at = now() - interval '10 days' where id = $1`, [id]);
      return id;
    };
    const clean = await mk();
    const disputed = await mk();
    const { refundsRepository } = await import('../src/modules/refunds/repository.js');
    await refundsRepository.create({ orderId: disputed, source: 'admin', requestedBy: null, requesterEmail: null, reason: 'Open case', photos: [], selection: 'all', windowDays: null });
    await ordersRepository.autoComplete(7, 100);
    expect((await client.query('select status::text as s from public.orders where id = $1', [clean])).rows[0].s).toBe('completed');
    expect((await client.query('select status::text as s from public.orders where id = $1', [disputed])).rows[0].s).toBe('delivered');
  });
});
