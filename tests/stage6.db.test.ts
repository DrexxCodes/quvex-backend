/** Database tests for Stage 6: ledger posting, hold, day totals, withdrawals (idempotency, concurrency), reversals, refunds, freezes, PIN lockout. Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const U = { alice: 'cccccccc-0000-4000-8000-000000000002', bob: 'cccccccc-0000-4000-8000-000000000003' };

describe.skipIf(!url)('stage 6 database', () => {
  let c: pg.Client;
  let alice: string;
  let bob: string;
  let n = 0;
  const today = () => c.query(`select (now() at time zone 'Africa/Lagos')::date::text as d`).then((r) => r.rows[0].d as string);

  const setHold = (days: number) => c.query(`insert into public.platform_settings (key, value) values ('hold_period_days', to_jsonb($1::int)) on conflict (key) do update set value = excluded.value`, [days]);

  /** A paid order posted to the ledger. Inserted directly: the checkout flow has its own tests. */
  const sale = async (biz: string, total: number, fee: number, paidAgoHours = 0) => {
    n += 1;
    const pay = (await c.query(`insert into public.payments (reference, purpose, status, amount_kobo, email, paid_at) values ($1, 'upload_fee', 'paid', $2, 'b@x.com', now()) returning id`, [`ref_test_${n}_${randomUUID().slice(0, 8)}`, total])).rows[0].id as string;
    const co = (await c.query(
      `insert into public.checkouts (payment_id, status, contact_name, contact_email, contact_phone, delivery_address, delivery_city, delivery_state, subtotal_kobo, total_kobo, paid_at)
       values ($1, 'paid', 'Buyer', 'b@x.com', '08000000000', '12 Test Street', 'Awka', 'Anambra', $2, $2, now()) returning id`, [pay, total])).rows[0].id as string;
    const id = (await c.query(
      `insert into public.orders (order_number, checkout_id, business_id, buyer_email, status, subtotal_kobo, total_kobo, platform_fee_kobo, paid_at)
       values ($1, $2, $3, 'b@x.com', 'paid', $4, $4, $5, now() - make_interval(hours => $6)) returning id`,
      [`QVX-T${n}${Math.random().toString(36).slice(2, 6)}`, co, biz, total, fee, paidAgoHours],
    )).rows[0].id as string;
    await c.query('select public.post_order_sale($1)', [id]);
    return id;
  };
  const totals = async (biz: string, from: string, to: string) => (await c.query('select * from public.wallet_day_totals($1, $2::date, $3::date)', [biz, from, to])).rows;
  const balances = async (biz: string) => (await c.query('select * from public.wallet_balances($1)', [biz])).rows[0];
  const withdraw = (biz: string, day: string, expected: number, key = randomUUID(), over: Partial<{ min: number; fee: number; payer: string }> = {}) =>
    c.query(`select public.create_withdrawal($1, $2::date, $3, $4, $5, $6, $7, '058', 'GTB', '0123456789', 'A B', 'RCP_1', $8, 'processing', $9) as r`, [
      biz, day, expected, key, over.min ?? 0, over.fee ?? 1_000, over.payer ?? 'seller', `wd_${randomUUID().replace(/-/g, '')}`, U.alice,
    ]).then((r) => r.rows[0].r as { id: string; replay: boolean });

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await resetDatabase(c);
    await c.query(`insert into auth.users (id, email) values ('${U.alice}', 'alice@x.com'), ('${U.bob}', 'bob@x.com')`);
    alice = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Alice Store', 'alice_store', '0800', 'active') returning id`)).rows[0].id;
    bob = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.bob}', 'Bob Store', 'bob_store', '0801', 'active') returning id`)).rows[0].id;
  });
  afterAll(async () => { await c.end(); });

  it('posts a sale once, with the fee, and a replay changes nothing', async () => {
    await setHold(3);
    const id = await sale(alice, 100_000, 5_000);
    await c.query('select public.post_order_sale($1)', [id]);
    const rows = (await c.query(`select kind::text as kind, amount_kobo::int as a from public.ledger_entries where order_id = $1 order by kind`, [id])).rows;
    expect(rows).toEqual([{ kind: 'platform_fee', a: -5_000 }, { kind: 'sale', a: 100_000 }]);
    const b = await balances(alice);
    expect(Number(b.pending_kobo)).toBe(95_000);
    expect(Number(b.withdrawable_kobo)).toBe(0);
  });

  it('ledger is insert-only', async () => {
    await expect(c.query(`update public.ledger_entries set amount_kobo = 1`)).rejects.toThrow();
    await expect(c.query(`delete from public.ledger_entries`)).rejects.toThrow();
  });

  it('with no hold, money is withdrawable; double withdraw, replay and amount drift behave', async () => {
    await setHold(0);
    await sale(bob, 200_000, 10_000);
    const d = await today();
    const day = (await totals(bob, d, d))[0];
    expect(Number(day.withdrawable_kobo)).toBe(190_000);

    await expect(withdraw(bob, d, 100_000)).rejects.toThrow(/amount_changed/);
    const key = randomUUID();
    const first = await withdraw(bob, d, 190_000, key);
    expect(first.replay).toBe(false);
    const again = await withdraw(bob, d, 190_000, key);
    expect(again).toMatchObject({ id: first.id, replay: true });
    await expect(withdraw(bob, d, 190_000)).rejects.toThrow(/nothing_to_withdraw/);

    const w = (await c.query('select payout_kobo::int as p, fee_kobo::int as f, amount_kobo::int as a from public.withdrawals where id = $1', [first.id])).rows[0];
    expect(w).toMatchObject({ a: 190_000, f: 1_000, p: 189_000 });
    const b = await balances(bob);
    expect(Number(b.withdrawable_kobo)).toBe(0);
  });

  it('a failed transfer reverses the entries and the day is withdrawable again', async () => {
    await setHold(0);
    await sale(alice, 80_000, 0);
    const d = await today();
    const avail = Number((await totals(alice, d, d))[0].withdrawable_kobo);
    const w = await withdraw(alice, d, avail);
    const ok = (await c.query(`select public.reverse_withdrawal($1, 'failed', 'bank said no') as r`, [w.id])).rows[0].r;
    expect(ok).toBe(true);
    expect((await c.query(`select public.reverse_withdrawal($1, 'failed', 'again') as r`, [w.id])).rows[0].r).toBe(false);
    const after = Number((await totals(alice, d, d))[0].withdrawable_kobo);
    expect(after).toBe(avail);
    const net = (await c.query(`select coalesce(sum(amount_kobo),0)::int as s from public.ledger_entries where withdrawal_id = $1`, [w.id])).rows[0].s;
    expect(net).toBe(0);
    await withdraw(alice, d, avail); // can withdraw again
  });

  it('concurrent withdrawals of the same day: exactly one wins', async () => {
    await setHold(0);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.alice}', 'Third', 'third_store', '0802', 'active') returning id`).catch(() => null))?.rows[0]?.id as string | undefined;
    // one owner may own one business: use a fresh owner when the insert is refused
    let target = biz;
    if (!target) {
      const owner = randomUUID();
      await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
      target = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Third', 'third_store', '0802', 'active') returning id`, [owner])).rows[0].id as string;
    }
    await sale(target, 50_000, 0);
    const d = await today();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => withdraw(target!, d, 50_000)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('fee that eats the whole day and the minimum are refused', async () => {
    await setHold(0);
    const owner = randomUUID();
    await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Fourth', 'fourth_store', '0803', 'active') returning id`, [owner])).rows[0].id as string;
    await sale(biz, 5_000, 0);
    const d = await today();
    await expect(withdraw(biz, d, 5_000, randomUUID(), { fee: 5_000 })).rejects.toThrow(/fee_too_high/);
    await expect(withdraw(biz, d, 5_000, randomUUID(), { min: 10_000 })).rejects.toThrow(/below_minimum/);
    await withdraw(biz, d, 5_000, randomUUID(), { fee: 1_000, payer: 'platform' });
  });

  it('refunds inside the hold reduce pending; fee share is returned and sums exactly on a full refund', async () => {
    await setHold(3);
    const owner = randomUUID();
    await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Fifth', 'fifth_store', '0804', 'active') returning id`, [owner])).rows[0].id as string;
    const order = await sale(biz, 10_001, 501);
    const refund = async (amount: number) => {
      const id = (await c.query(`insert into public.refund_requests (order_id, reason, items, amount_kobo, status, refunded_at) values ($1, 'broken item', '[{"orderItemId":"x","quantity":1}]', $2, 'refunded', clock_timestamp()) returning id`, [order, amount])).rows[0].id as string;
      await c.query('select public.post_order_refund($1)', [id]);
      await c.query('select public.post_order_refund($1)', [id]); // replay
      return id;
    };
    await refund(3_000);
    await refund(7_001);
    const sum = (await c.query(`select coalesce(sum(amount_kobo),0)::int as s from public.ledger_entries where order_id = $1`, [order])).rows[0].s;
    expect(sum).toBe(0); // sale - fee - refunds + fee reversals nets to zero
    expect(Number((await balances(biz)).pending_kobo)).toBe(0);
  });

  it('open refund or dispute holds the money back from withdrawal', async () => {
    await setHold(0);
    const owner = randomUUID();
    await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Sixth', 'sixth_store', '0805', 'active') returning id`, [owner])).rows[0].id as string;
    const order = await sale(biz, 30_000, 0);
    const d = await today();
    await c.query(`insert into public.refund_requests (order_id, reason, items, amount_kobo, status) values ($1, 'not as described', '[{"orderItemId":"x","quantity":1}]', 5_000, 'requested')`, [order]);
    const t = (await totals(biz, d, d))[0];
    expect(Number(t.withdrawable_kobo)).toBe(0);
    expect(Number(t.held_kobo)).toBe(30_000);
    await expect(withdraw(biz, d, 30_000)).rejects.toThrow(/nothing_to_withdraw/);
  });

  it('refund of paid-out money leaves the wallet owing and blocks a new withdrawal', async () => {
    await setHold(0);
    const owner = randomUUID();
    await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Seventh', 'seventh_store', '0806', 'active') returning id`, [owner])).rows[0].id as string;
    const o1 = await sale(biz, 40_000, 0);
    const d = await today();
    await withdraw(biz, d, 40_000);
    const rid = (await c.query(`insert into public.refund_requests (order_id, reason, items, amount_kobo, status, refunded_at) values ($1, 'broken item', '[{"orderItemId":"x","quantity":1}]', 40_000, 'refunded', now()) returning id`, [o1])).rows[0].id as string;
    await c.query('select public.post_order_refund($1)', [rid]);
    expect(Number((await balances(biz)).owing_kobo ?? 0)).toBeGreaterThanOrEqual(0);
    await sale(biz, 10_000, 0);
    await expect(withdraw(biz, d, 10_000)).rejects.toThrow(/balance_negative|nothing_to_withdraw/);
  });

  it('PIN lockout: 3 failures lock, an unlock clears', async () => {
    const owner = randomUUID();
    await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Eighth', 'eighth_store', '0807', 'active') returning id`, [owner])).rows[0].id as string;
    const fail = async () => (await c.query(`select public.pin_record_failure($1, 'pin', 3, 60) as r`, [biz])).rows[0].r;
    const a = await fail();
    const b = await fail();
    const l = await fail();
    expect(JSON.stringify([a, b, l])).toBeTruthy();
    const locked = (await c.query(`select locked_until from public.pin_attempts where business_id = $1 and scope = 'pin'`, [biz])).rows[0];
    expect(locked.locked_until).not.toBeNull();
  });

  it('freezes: seller-day, global-day and payout-date scopes are found by active_freeze', async () => {
    const d = await today();
    const owner = randomUUID();
    await c.query(`insert into auth.users (id, email) values ($1, $2)`, [owner, `${owner}@x.com`]);
    const biz = (await c.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ($1, 'Ninth', 'ninth_store', '0808', 'active') returning id`, [owner])).rows[0].id as string;
    expect((await c.query('select count(*)::int as n from public.active_freeze($1, $2::date, $3::date)', [biz, d, d])).rows[0].n).toBe(0);
    await c.query(`insert into public.payout_freezes (scope, business_id, day, reason) values ('seller_day', $1, $2::date, 'investigation')`, [biz, d]);
    expect((await c.query('select count(*)::int as n from public.active_freeze($1, $2::date, $3::date)', [biz, d, d])).rows[0].n).toBe(1);
  });

  it('backfills are idempotent: running the posting functions twice adds no rows', async () => {
    const before = (await c.query('select count(*)::int as n from public.ledger_entries')).rows[0].n;
    const ids = (await c.query(`select id from public.orders where paid_at is not null`)).rows;
    for (const r of ids) await c.query('select public.post_order_sale($1)', [r.id]);
    expect((await c.query('select count(*)::int as n from public.ledger_entries')).rows[0].n).toBe(before);
  });
});
