import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { ratingView, reviewerName } from '../../lib/rating.js';
import type { AuthContext } from '../auth/types.js';
import { buyerRole } from '../orders/access.js';
import type { BuyerAccess } from '../orders/access.js';
import { ordersRepository } from '../orders/repository.js';
import { escrowRepository } from '../escrow/repository.js';
import { settingsService } from '../settings/service.js';
import { reviewsRepository as repo } from './repository.js';
import { ownReviewView } from './rules.js';
import type { EditResult, ReviewView, SubmitResult } from './types.js';

interface Input { rating: number; body?: string | undefined }

function failSubmit(res: SubmitResult, what: string): asserts res is Extract<SubmitResult, { result: 'ok' }> {
  if (res.result === 'not_found') throw notFound(`${what} not found`);
  if (res.result === 'not_reviewable') throw unprocessable('NOT_REVIEWABLE', what === 'Booking' ? 'You can rate the agent once you have the lodge and the money is released.' : 'You can rate the seller once your order has been delivered.');
  if (res.result === 'already_reviewed') throw conflict(`You have already reviewed this ${what === 'Booking' ? 'booking' : 'order'}.`);
}

function failEdit(res: EditResult): asserts res is Extract<EditResult, { result: 'ok' }> {
  if (res.result === 'not_found') throw notFound('You have not reviewed this yet');
  if (res.result === 'removed') throw unprocessable('REVIEW_REMOVED', 'This review was removed by Quvex and can no longer be changed.');
  if (res.result === 'window_closed') throw unprocessable('EDIT_WINDOW_CLOSED', 'The time to change this review has passed.');
}

export const reviewsService = {
  // ---------------------------------------------------------------------------------------------- an order
  /** The buyer (signed in, or holding the order link) rates the seller of one order. Once per order, only after delivery. */
  async submit(access: BuyerAccess, orderId: string, input: Input) {
    const o = await ordersRepository.get(orderId);
    if (!o) throw notFound('Order not found');
    const role = buyerRole({ buyerId: o.buyer_id, checkoutId: o.checkout_id }, access);
    const name = reviewerName(o.contact_name);
    const res = await repo.submit({ orderId: o.id, rating: input.rating, body: input.body, name, reviewerId: role === 'buyer' ? (access.auth?.userId ?? null) : null });
    failSubmit(res, 'Order');
    const own = (await repo.forOrder(o.id))!;
    const items = (await ordersRepository.items(o.id)).map((i) => ({ kind: 'product' as const, productId: i.product_id, lodgeSlug: null, title: i.title }));
    const review: ReviewView = { id: res.id, rating: own.rating, body: own.body, reviewerName: name, createdAt: own.createdAt.toISOString(), editedAt: null, items };
    return { review, rating: { average: res.average, count: res.count } };
  },

  /** The buyer changes their review of an order while the edit window is open. */
  async edit(access: BuyerAccess, orderId: string, input: Input) {
    const o = await ordersRepository.get(orderId);
    if (!o) throw notFound('Order not found');
    buyerRole({ buyerId: o.buyer_id, checkoutId: o.checkout_id }, access);
    return editExisting(await repo.forOrder(o.id), input);
  },

  // ---------------------------------------------------------------------------------------------- a lodge booking
  /** The student rates the agent after the lodge booking is released. Signed in; only the student who booked. */
  async submitLodge(auth: AuthContext, escrowId: string, input: Input) {
    const e = await escrowRepository.get(escrowId);
    if (!e || e.buyer_id !== auth.userId) throw notFound('Booking not found');
    const name = reviewerName(e.contact_name);
    const res = await repo.submitLodge({ escrowId: e.id, rating: input.rating, body: input.body, name, reviewerId: auth.userId });
    failSubmit(res, 'Booking');
    const own = (await repo.forEscrow(e.id))!;
    const review: ReviewView = { id: res.id, rating: own.rating, body: own.body, reviewerName: name, createdAt: own.createdAt.toISOString(), editedAt: null, items: [{ kind: 'lodge', productId: null, lodgeSlug: e.listing_slug, title: e.title }] };
    return { review, rating: { average: res.average, count: res.count } };
  },

  async editLodge(auth: AuthContext, escrowId: string, input: Input) {
    const e = await escrowRepository.get(escrowId);
    if (!e || e.buyer_id !== auth.userId) throw notFound('Booking not found');
    return editExisting(await repo.forEscrow(e.id), input);
  },

  // ---------------------------------------------------------------------------------------------- the public list
  /** Public: a store's reviews with its current average. */
  async listForStore(username: string, limit: number, cursor: string | undefined) {
    const store = await repo.storeRating(username);
    if (!store) throw notFound('Store not found');
    const page = await repo.list(store.id, limit, cursor);
    return { summary: ratingView(store.average, store.count), ...page };
  },

  // ---------------------------------------------------------------------------------------------- admin
  /** Admin: every review of a store, removed ones included. */
  async listForAdmin(businessId: string, limit: number, cursor: string | undefined) {
    const store = await repo.ratingOf(businessId);
    if (!store) throw notFound('Store not found');
    return { summary: ratingView(store.average, store.count), ...(await repo.listForAdmin(businessId, limit, cursor)) };
  },

  /** Admin: take a review down. The reason is required and the reviewer reads it. */
  async remove(admin: { id: string; email: string | null }, reviewId: string, reason: string) {
    const res = await repo.remove({ reviewId, adminId: admin.id, adminEmail: admin.email, reason });
    if (res.result === 'not_found') throw notFound('Review not found');
    if (res.result === 'already_removed') throw conflict('This review has already been removed.');
    return { rating: { average: res.average, count: res.count } };
  },
};

async function editExisting(row: Awaited<ReturnType<typeof repo.byId>>, input: Input) {
  if (!row) throw notFound('You have not reviewed this yet');
  const { reviewEditWindowHours: windowHours } = await settingsService.getAll();
  const res = await repo.edit({ reviewId: row.id, rating: input.rating, body: input.body, windowHours });
  failEdit(res);
  const fresh = (await repo.byId(row.id))!;
  return { review: ownReviewView(fresh, 'buyer', windowHours)!, rating: { average: res.average, count: res.count } };
}
