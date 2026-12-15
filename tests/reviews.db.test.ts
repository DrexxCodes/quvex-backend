/** Database tests for seller reviews: the incremental rating, one review per order, delivered only, concurrency, the public list and the auto-confirm job. Needs TEST_DATABASE_URL (it DROPS schemas). */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextRating } from '../src/lib/rating.js';
import type { checkoutRepository } from '../src/modules/checkout/repository.js';
import type { ordersRepository } from '../src/modules/orders/repository.js';
import type { reviewsRepository } from '../src/modules/reviews/repository.js';
import type { reviewsService } from '../src/modules/reviews/service.js';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const U = { seller: 'cccccccc-0000-4000-8000-000000000001', buyer: 'cccccccc-0000-4000-8000-000000000002', other: 'cccccccc-0000-4000-8000-000000000003', admin: 'cccccccc-0000-4000-8000-000000000004' };
const ctx = (id: string) => ({ userId: id, email: `${id.slice(-1)}@x.com`, role: 'user', business: null }) as never;
const contact = { name: 'Buyer One', email: 'buyer@x.com', phone: '08012345678' };
const delivery = { address: '12 Test Street', city: 'Awka', state: 'Anambra' };

describe.skipIf(!url)('seller reviews database', () => {
  let client: pg.Client;
  let biz: string;
  let cat: string;
  let n = 0;
  let checkout: typeof checkoutRepository;
  let reviews: typeof reviewsService;
  let repo: typeof reviewsRepository;
  let orders: typeof ordersRepository;

  const product = async (title: string) =>
    (await client.query(`insert into public.products (business_id, category_id, title, price_kobo, status, track_quantity) values ($1, $2, $3, 50000, 'active', false) returning id`, [biz, cat, title])).rows[0].id as string;

  /** A paid order of the seller's, moved to `status`. Returns its id. */
  async function order(status: string, opts: { buyer?: string | null; title?: string; deliveredDaysAgo?: number } = {}): Promise<{ id: string; productId: string }> {
    n += 1;
    const productId = await product(opts.title ?? `Thing ${n}`);
    const r = await checkout.create({
      reference: `rv_${n}_${Math.random().toString(36).slice(2, 10)}`, idempotencyKey: `rvkey-${n}-${Math.random().toString(36).slice(2, 10)}`,
      buyerId: opts.buyer === undefined ? U.buyer : opts.buyer, buyerEmail: contact.email, buyerBusinessId: null, contact, delivery,
      lines: [{ productId, quantity: 1, valueIds: [] }], fees: { feePercentBps: 500, feeFlatKobo: 0 }, reservationMinutes: 15, minimumKobo: 10_000,
    });
    if (!r.ok) throw new Error('checkout failed');
    const ref = (await client.query('select p.reference from public.checkouts c join public.payments p on p.id = c.payment_id where c.id = $1', [r.checkoutId])).rows[0].reference;
    const { paymentsRepository } = await import('../src/modules/payments/repository.js');
    await paymentsRepository.settle(ref, 'success');
    await checkout.fulfil(r.checkoutId);
    const id = (await client.query('select id from public.orders where checkout_id = $1', [r.checkoutId])).rows[0].id as string;
    if (status !== 'paid') await client.query(`update public.orders set status = $2::public.order_status, delivered_at = case when $2::text in ('delivered','completed') then now() - make_interval(days => $3::int) end where id = $1`, [id, status, opts.deliveredDaysAgo ?? 0]);
    return { id, productId };
  }
  const rating = async () => (await client.query('select rating_sum, rating_count, rating_avg::float8 as avg from public.businesses where id = $1', [biz])).rows[0] as { rating_sum: number; rating_count: number; avg: number | null };
  /** The rating columns must always equal what the live (not removed) reviews add up to. */
  const consistent = async () => {
    const r = await rating();
    const agg = (await client.query(`select coalesce(sum(rating), 0)::int as s, count(*)::int as c from public.seller_reviews where business_id = $1 and removed_at is null`, [biz])).rows[0] as { s: number; c: number };
    expect({ sum: r.rating_sum, count: r.rating_count, avg: r.avg }).toEqual({ sum: agg.s, count: agg.c, avg: agg.c ? Math.round((agg.s / agg.c) * 10) / 10 : null });
  };
  const setWindow = (hours: number) => client.query(`update public.platform_settings set value = to_jsonb($1::int) where key = 'review_edit_window_hours'`, [hours]);

  /** A lodge booking of the agent, in the given escrow status. */
  async function lodgeBooking(status: string): Promise<{ id: string; slug: string; listingId: string; title: string }> {
    n += 1;
    const slug = `rv-lodge-${n}-${Math.random().toString(36).slice(2, 8)}`;
    const title = `Lodge ${n}`;
    const listingId = (await client.query(
      `insert into public.lodge_listings (business_id, slug, title, description, status, annual_rent_kobo, caution_fee_kobo, agency_fee_kobo, state, zone, campus, room_type, published_at)
       values ($1, $2, $3, 'A clean room near campus with water and light', 'active', 20000000, 2000000, 1000000, 'Anambra', 'Ifite', 'Awka Campus', 'self_contain', now()) returning id`, [biz, slug, title])).rows[0].id as string;
    const pay = (await client.query(`insert into public.payments (reference, purpose, amount_kobo, email) values ($1, 'lodge', 20000000, 'buyer@x.com') returning id`, [`lg_${n}_${Math.random().toString(36).slice(2, 10)}`])).rows[0].id as string;
    const id = (await client.query(
      `insert into public.escrows (escrow_number, listing_id, business_id, buyer_id, buyer_email, payment_id, status, title, location_text, annual_rent_kobo, subtotal_kobo, total_kobo, contact_name, contact_phone, terms_accepted_at, release_days, release_at)
       values ($1, $2, $3, $4, 'buyer@x.com', $5, $6, $7, 'Ifite, Awka', 20000000, 20000000, 20000000, 'Buyer One', '08012345678', now(), 7, now() + interval '7 days') returning id`,
      [`LG-T${n}${Math.random().toString(36).slice(2, 6)}`.toUpperCase(), listingId, biz, U.buyer, pay, status, title])).rows[0].id as string;
    return { id, slug, listingId, title };
  }

  const submit = (id: string, stars: number, body?: string) => repo.submit({ orderId: id, rating: stars, body, name: 'Buyer O.', reviewerId: U.buyer });

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await resetDatabase(client);
    await client.query(`insert into auth.users (id, email) values ('${U.seller}', 'seller@x.com'), ('${U.buyer}', 'buyer@x.com'), ('${U.other}', 'other@x.com'), ('${U.admin}', 'admin@x.com')`);
    biz = (await client.query(`insert into public.businesses (owner_id, store_name, username, contact_phone, status) values ('${U.seller}', 'Rated Store', 'rated_store', '0800', 'active') returning id`)).rows[0].id;
    cat = (await client.query(`insert into public.categories (name, slug) values ('Bags', 'bags') returning id`)).rows[0].id;
    process.env.DATABASE_URL = url;
    checkout = (await import('../src/modules/checkout/repository.js')).checkoutRepository;
    reviews = (await import('../src/modules/reviews/service.js')).reviewsService;
    repo = (await import('../src/modules/reviews/repository.js')).reviewsRepository;
    orders = (await import('../src/modules/orders/repository.js')).ordersRepository;
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await client.end();
  });

  it('a new store has no rating', async () => {
    expect(await rating()).toEqual({ rating_sum: 0, rating_count: 0, avg: null });
  });

  it('only a delivered or completed order can be reviewed', async () => {
    for (const status of ['paid', 'processing', 'shipped', 'cancelled', 'refunded', 'disputed']) {
      const o = await order(status);
      expect(await submit(o.id, 5), status).toEqual({ result: 'not_reviewable' });
    }
    expect(await submit('00000000-0000-4000-8000-000000000000', 5)).toEqual({ result: 'not_found' });
    expect((await rating()).rating_count).toBe(0);
  });

  it('keeps the average exact, one review at a time, and each order can be reviewed once', async () => {
    let totals = { sum: 0, count: 0 };
    for (const [i, stars] of [5, 4, 4, 3, 5, 2].entries()) {
      const o = await order(i % 2 ? 'completed' : 'delivered');
      const res = await submit(o.id, stars, i === 0 ? '  Great seller  ' : undefined);
      const want = nextRating(totals, stars);
      totals = { sum: want.sum, count: want.count };
      expect(res).toMatchObject({ result: 'ok', average: want.average, count: want.count });
      expect(await rating()).toEqual({ rating_sum: want.sum, rating_count: want.count, avg: want.average });
      if (i === 0) expect(await submit(o.id, 1)).toEqual({ result: 'already_reviewed' });
    }
    expect(await rating()).toEqual({ rating_sum: 23, rating_count: 6, avg: 3.8 });
    expect((await client.query(`select body from public.seller_reviews order by created_at limit 1`)).rows[0].body).toBe('Great seller');
  });

  it('counts every review when several land at the same moment', async () => {
    const before = await rating();
    const os = await Promise.all(Array.from({ length: 6 }, () => order('delivered')));
    const stars = [5, 1, 4, 4, 2, 5];
    const res = await Promise.all(os.map((o, i) => submit(o.id, stars[i]!)));
    expect(res.every((r) => r.result === 'ok')).toBe(true);
    const after = await rating();
    expect(after.rating_count).toBe(before.rating_count + 6);
    expect(after.rating_sum).toBe(before.rating_sum + 21);
    expect(after.avg).toBe(Math.round((after.rating_sum / after.rating_count) * 10) / 10);
  });

  it('rejects stars outside 1 to 5 and lets the seller know about a new review', async () => {
    const o = await order('delivered');
    await expect(submit(o.id, 6)).rejects.toThrow();
    await expect(submit(o.id, 0)).rejects.toThrow();
    const before = Number((await client.query(`select count(*) from public.notifications where user_id = $1 and kind = 'review_received'`, [U.seller])).rows[0].count);
    await submit(o.id, 4, 'Fast delivery');
    const n2 = (await client.query(`select title, body, link, email_status from public.notifications where user_id = $1 and kind = 'review_received' order by created_at desc limit 1`, [U.seller])).rows[0];
    expect(Number((await client.query(`select count(*) from public.notifications where user_id = $1 and kind = 'review_received'`, [U.seller])).rows[0].count)).toBe(before + 1);
    expect(n2).toMatchObject({ title: 'New 4-star review', body: 'Fast delivery', link: '/seller/@rated_store', email_status: 'skipped' });
  });

  it('the service: only the buyer can review, and the name is shortened', async () => {
    const o = await order('delivered', { title: 'Blue Backpack' });
    const stranger = { auth: { userId: U.other } } as never;
    await expect(reviews.submit(stranger, o.id, { rating: 5 })).rejects.toMatchObject({ statusCode: 404 });
    const done = await reviews.submit({ auth: { userId: U.buyer } } as never, o.id, { rating: 5, body: 'Lovely' });
    expect(done.review).toMatchObject({ rating: 5, body: 'Lovely', reviewerName: 'Buyer O.', items: [{ kind: 'product', productId: o.productId, title: 'Blue Backpack' }] });
    expect(done.rating.count).toBe((await rating()).rating_count);
    await expect(reviews.submit({ auth: { userId: U.buyer } } as never, o.id, { rating: 3 })).rejects.toMatchObject({ statusCode: 409 });
    const paid = await order('paid');
    await expect(reviews.submit({ auth: { userId: U.buyer } } as never, paid.id, { rating: 3 })).rejects.toMatchObject({ statusCode: 422 });
  });

  it('the public list is newest first, paged, and links a product only while it is listed', async () => {
    const o = await order('delivered', { title: 'Gone Soon' });
    await submit(o.id, 3, 'Okay');
    await client.query(`update public.products set status = 'archived' where id = $1`, [o.productId]);
    const first = await reviews.listForStore('rated_store', 3, undefined);
    expect(first.items).toHaveLength(3);
    expect(first.items[0]).toMatchObject({ rating: 3, body: 'Okay', items: [{ productId: null, title: 'Gone Soon' }] });
    expect(first.summary).toEqual({ average: (await rating()).avg, count: (await rating()).rating_count });
    expect(first.nextCursor).not.toBeNull();
    const second = await reviews.listForStore('rated_store', 3, first.nextCursor ?? undefined);
    expect(second.items).toHaveLength(3);
    expect(second.items.map((r) => r.id).some((id) => first.items.some((f) => f.id === id))).toBe(false);
    const times = [...first.items, ...second.items].map((r) => r.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    await expect(reviews.listForStore('nobody_here', 3, undefined)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('an order shows its own review, and can.review closes once it is rated', async () => {
    const { orderResponse } = await import('../src/modules/orders/schema.js');
    const { ordersService } = await import('../src/modules/orders/service.js');
    const { sellersRepository } = await import('../src/modules/sellers/repository.js');
    const buyer = { auth: { userId: U.buyer } } as never;
    const o = await order('completed');
    // the real order, through the real response schema (a missing or extra field would be a 500 for shoppers)
    let view = orderResponse.parse({ order: await ordersService.getForBuyer(buyer, o.id) }).order;
    expect(view.review).toBeNull();
    expect(view.can.review).toBe(true);
    await reviews.submit(buyer, o.id, { rating: 5, body: 'Perfect' });
    view = orderResponse.parse({ order: await ordersService.getForBuyer(buyer, o.id) }).order;
    expect(view.review).toMatchObject({ rating: 5, body: 'Perfect' });
    expect(view.can.review).toBe(false);
    // sellers never get the buyer's action, but do see the review
    const seller = orderResponse.parse({ order: await ordersService.getForSeller(biz, o.id) }).order;
    expect(seller.can.review).toBe(false);
    expect(seller.review).toMatchObject({ rating: 5 });
    const paid = await order('paid');
    expect((await ordersService.getForBuyer(buyer, paid.id)).can.review).toBe(false);
    // the public storefront shows the same rating
    const r = await rating();
    expect((await sellersRepository.getPublic('rated_store'))?.rating).toEqual({ average: r.avg, count: r.rating_count });
  });

  // ------------------------------------------------------------------------------------------------------------ lodge reviews
  it('lodge: the student can rate the agent once the booking is released, and only then', async () => {
    const { escrowService } = await import('../src/modules/escrow/service.js');
    for (const status of ['held', 'disputed', 'refunded', 'cancelled', 'pending_payment']) {
      const e = await lodgeBooking(status);
      expect(await repo.submitLodge({ escrowId: e.id, rating: 5, body: undefined, name: 'Buyer O.', reviewerId: U.buyer }), status).toEqual({ result: 'not_reviewable' });
    }
    const e = await lodgeBooking('released');
    const before = await rating();
    expect((await escrowService.view(ctx(U.buyer), e.id)).can).toMatchObject({ review: true, editReview: false });
    await expect(reviews.submitLodge(ctx(U.other), e.id, { rating: 5 })).rejects.toMatchObject({ statusCode: 404 });
    const done = await reviews.submitLodge(ctx(U.buyer), e.id, { rating: 4, body: 'Room was as shown' });
    expect(done.review).toMatchObject({ rating: 4, reviewerName: 'Buyer O.', items: [{ kind: 'lodge', productId: null, lodgeSlug: e.slug, title: e.title }] });
    expect((await rating()).rating_count).toBe(before.rating_count + 1);
    await expect(reviews.submitLodge(ctx(U.buyer), e.id, { rating: 2 })).rejects.toMatchObject({ statusCode: 409 });
    const view = await escrowService.view(ctx(U.buyer), e.id);
    expect(view.can.review).toBe(false);
    expect(view.can.editReview).toBe(true);
    expect(view.review).toMatchObject({ rating: 4, body: 'Room was as shown', removed: false });
    expect((await escrowService.view(ctx(U.seller), e.id)).can.review).toBe(false);
    await consistent();
    // the public list links the lodge while it is listed
    const top = (await reviews.listForStore('rated_store', 30, undefined)).items.find((r) => r.id === done.review.id)!;
    expect(top.items).toEqual([{ kind: 'lodge', productId: null, lodgeSlug: e.slug, title: e.title }]);
    await client.query(`update public.lodge_listings set status = 'archived' where id = $1`, [e.listingId]);
    expect((await reviews.listForStore('rated_store', 30, undefined)).items.find((r) => r.id === done.review.id)!.items[0]).toMatchObject({ lodgeSlug: null, title: e.title });
  });

  // ------------------------------------------------------------------------------------------------------------ editing
  it('edit: inside the window the buyer can change stars and words, and the rating follows exactly', async () => {
    await setWindow(48);
    const o = await order('delivered');
    const buyer = { auth: { userId: U.buyer } } as never;
    await reviews.submit(buyer, o.id, { rating: 5, body: 'Great' });
    const before = await rating();
    const { ordersService } = await import('../src/modules/orders/service.js');
    let view = await ordersService.getForBuyer(buyer, o.id);
    expect(view.can.editReview).toBe(true);
    expect(view.review?.editableUntil).not.toBeNull();

    const res = await reviews.edit(buyer, o.id, { rating: 2 });
    expect(res.review).toMatchObject({ rating: 2, body: null, removed: false });
    expect(res.review.editedAt).not.toBeNull();
    const after = await rating();
    expect(after.rating_sum).toBe(before.rating_sum - 3);
    expect(after.rating_count).toBe(before.rating_count);
    expect(res.rating).toEqual({ average: after.avg, count: after.rating_count });
    await consistent();
    view = await ordersService.getForBuyer(buyer, o.id);
    expect(view.review).toMatchObject({ rating: 2, body: null });
    // the public list says it was edited, and an unchanged save changes nothing
    expect((await reviews.listForStore('rated_store', 30, undefined)).items.find((r) => r.rating === 2 && r.editedAt)).toBeTruthy();
    await reviews.edit(buyer, o.id, { rating: 2 });
    expect(await rating()).toEqual(after);
    // only the buyer
    await expect(reviews.edit({ auth: { userId: U.other } } as never, o.id, { rating: 5 })).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.edit(buyer, (await order('delivered')).id, { rating: 5 })).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.edit(buyer, o.id, { rating: 6 } as never)).rejects.toThrow();
  });

  it('edit: the window is the admin setting, measured from the first post, and 0 turns it off', async () => {
    const { ordersService } = await import('../src/modules/orders/service.js');
    const buyer = { auth: { userId: U.buyer } } as never;
    const o = await order('delivered');
    await reviews.submit(buyer, o.id, { rating: 3 });
    await client.query(`update public.seller_reviews set created_at = now() - interval '3 days' where order_id = $1`, [o.id]);
    await setWindow(48);
    await expect(reviews.edit(buyer, o.id, { rating: 5 })).rejects.toMatchObject({ statusCode: 422, code: 'EDIT_WINDOW_CLOSED' });
    expect((await ordersService.getForBuyer(buyer, o.id)).can.editReview).toBe(false);
    await setWindow(100);
    expect((await ordersService.getForBuyer(buyer, o.id)).can.editReview).toBe(true);
    await expect(reviews.edit(buyer, o.id, { rating: 5 })).resolves.toBeTruthy();
    await setWindow(0);
    expect((await ordersService.getForBuyer(buyer, o.id)).can.editReview).toBe(false);
    await expect(reviews.edit(buyer, o.id, { rating: 1 })).rejects.toMatchObject({ code: 'EDIT_WINDOW_CLOSED' });
    await setWindow(48);
    await consistent();
  });

  // ------------------------------------------------------------------------------------------------------------ removal by an admin
  it('admin: removing a review recalculates the rating, tells the reviewer, is audited, and cannot be re-reviewed', async () => {
    const { ordersService } = await import('../src/modules/orders/service.js');
    const admin = { id: U.admin, email: 'admin@x.com' };
    const buyer = { auth: { userId: U.buyer } } as never;
    const o = await order('completed', { title: 'Phone Case' });
    const made = await reviews.submit(buyer, o.id, { rating: 1, body: 'Scam!!' });
    const before = await rating();

    // the admin sees every review of the store with who and from where
    const list = await reviews.listForAdmin(biz, 50, undefined);
    const row = list.items.find((r) => r.id === made.review.id)!;
    expect(row).toMatchObject({ kind: 'order', rating: 1, body: 'Scam!!', reviewerName: 'Buyer O.', reviewerEmail: 'buyer@x.com', titles: ['Phone Case'], removed: null });
    expect(row.reference).toMatch(/^QV-/);
    expect(list.summary).toEqual({ average: before.avg, count: before.rating_count });
    expect(list.items.some((r) => r.kind === 'lodge')).toBe(true);

    await expect(reviews.remove(admin, made.review.id, 'x')).rejects.toThrow();
    const res = await reviews.remove(admin, made.review.id, 'Abusive language');
    const after = await rating();
    expect(after.rating_sum).toBe(before.rating_sum - 1);
    expect(after.rating_count).toBe(before.rating_count - 1);
    expect(res.rating).toEqual({ average: after.avg, count: after.rating_count });
    await consistent();

    // hidden from shoppers, kept for the admin
    expect((await reviews.listForStore('rated_store', 50, undefined)).items.some((r) => r.id === made.review.id)).toBe(false);
    expect((await reviews.listForAdmin(biz, 50, undefined)).items.find((r) => r.id === made.review.id)!.removed).toMatchObject({ reason: 'Abusive language' });
    await expect(reviews.remove(admin, made.review.id, 'Again please')).rejects.toMatchObject({ statusCode: 409 });
    await expect(reviews.remove(admin, '00000000-0000-4000-8000-000000000000', 'Nothing there')).rejects.toMatchObject({ statusCode: 404 });

    // the reviewer is told, with the reason, and it is on the store's audit history
    const note = (await client.query(`select title, body, link, email_status from public.notifications where user_id = $1 and kind = 'review_removed' order by created_at desc limit 1`, [U.buyer])).rows[0];
    expect(note).toMatchObject({ title: 'Your review was removed', link: `/orders/${o.id}`, email_status: 'skipped' });
    expect(note.body).toContain('Rated Store');
    expect(note.body).toContain('Abusive language');
    const audit = (await client.query(`select actor_id, action, entity_type, entity_id, details from public.audit_logs where action = 'review.remove' order by created_at desc limit 1`)).rows[0];
    expect(audit).toMatchObject({ actor_id: U.admin, entity_type: 'business', entity_id: biz });
    expect(audit.details).toMatchObject({ reviewId: made.review.id, rating: 1, reason: 'Abusive language' });

    // the buyer is told on their order and cannot review again or edit; the seller never sees it
    const bv = await ordersService.getForBuyer(buyer, o.id);
    expect(bv.review).toMatchObject({ removed: true, removalReason: 'Abusive language' });
    expect(bv.can).toMatchObject({ review: false, editReview: false });
    expect(await submit(o.id, 5)).toEqual({ result: 'already_reviewed' });
    await expect(reviews.edit(buyer, o.id, { rating: 5 })).rejects.toMatchObject({ statusCode: 422, code: 'REVIEW_REMOVED' });
    const sv = await ordersService.getForSeller(biz, o.id);
    expect(sv.review).toBeNull();
  });

  it('admin: removing a lodge review tells the student and points at the booking; the last review going clears the rating', async () => {
    const admin = { id: U.admin, email: 'admin@x.com' };
    const e = await lodgeBooking('released');
    const made = await reviews.submitLodge(ctx(U.buyer), e.id, { rating: 3 });
    await reviews.remove(admin, made.review.id, 'Not about this agent');
    expect((await client.query(`select link from public.notifications where user_id = $1 and kind = 'review_removed' order by created_at desc limit 1`, [U.buyer])).rows[0].link).toBe(`/account/lodges/${e.id}`);
    await consistent();
    // remove everything that is left: the store goes back to "no ratings yet"
    for (const r of (await reviews.listForAdmin(biz, 100, undefined)).items.filter((x) => !x.removed)) await reviews.remove(admin, r.id, 'Clearing the test store');
    expect(await rating()).toEqual({ rating_sum: 0, rating_count: 0, avg: null });
    const { sellersRepository } = await import('../src/modules/sellers/repository.js');
    expect((await sellersRepository.getPublic('rated_store'))?.rating).toBeNull();
    expect((await reviews.listForStore('rated_store', 10, undefined)).summary).toBeNull();
  });

  it('auto confirm: a delivered order with no confirmation and no open refund completes after the days, the others wait', async () => {
    const old = await order('delivered', { deliveredDaysAgo: 8 });
    const fresh = await order('delivered', { deliveredDaysAgo: 2 });
    const withRefund = await order('delivered', { deliveredDaysAgo: 9 });
    const shipped = await order('shipped');
    await client.query(`insert into public.refund_requests (order_id, reason, items, amount_kobo) values ($1, 'Not as described', '[{"quantity": 1}]'::jsonb, 10000)`, [withRefund.id]);
    const done = await orders.autoComplete(7, 50);
    expect(done).toBeGreaterThanOrEqual(1);
    const st = async (id: string) => (await client.query('select status::text as s from public.orders where id = $1', [id])).rows[0].s;
    expect(await st(old.id)).toBe('completed');
    expect(await st(fresh.id)).toBe('delivered');
    expect(await st(withRefund.id)).toBe('delivered');
    expect(await st(shipped.id)).toBe('shipped');
    const ev = (await client.query(`select message, actor_role from public.order_events where order_id = $1 and kind = 'order_completed'`, [old.id])).rows[0];
    expect(ev).toMatchObject({ actor_role: 'system' });
    expect(ev.message).toContain('7 days');
  });
});
