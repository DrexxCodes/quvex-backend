import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { PaystackError, paystackFailure } from '../../providers/paystack/index.js';
import { auditRepository } from '../audit/repository.js';
import type { AuthContext } from '../auth/types.js';
import { paystackConfigService, paystackFactory } from '../payments/paystack.service.js';
import { settingsService } from '../settings/service.js';
import { reviewsRepository } from '../reviews/repository.js';
import { canEditReview, ownReviewView } from '../reviews/rules.js';
import { issueEscrowRefund } from './refund.js';
import { escrowRepository as repo } from './repository.js';
import type { EscrowRow } from './repository.js';
import { refundAmountError } from './rules.js';
import { settleEscrow } from './settlement.js';
import { DISPUTE_PHOTO_LIMIT } from './types.js';
import type { CheckoutStart, DisputeOutcome, EscrowStatus, EscrowSummary, EscrowView, Party, PayOutcome } from './types.js';
import { partyOf, toSummary, toView } from './views.js';

const notConfigured = () => new AppError(503, 'PAYSTACK_NOT_CONFIGURED', 'Payments are not set up yet. Please try again later.');
const isUnique = (err: unknown) => (err as { code?: string })?.code === '23505';

/** Evidence photos must sit in the caller's own folder of the refund-evidence bucket (the same bucket refunds use). */
function checkPhotos(photos: readonly string[], userId: string) {
  if (!photos.length) return;
  if (photos.length > DISPUTE_PHOTO_LIMIT) throw badRequest(`Attach at most ${DISPUTE_PHOTO_LIMIT} photos`);
  const prefix = `${config.SUPABASE_URL ?? ''}/storage/v1/object/public/refund-evidence/${userId}/`;
  if (!config.SUPABASE_URL || !photos.every((u) => u.startsWith(prefix))) throw badRequest('Photos must be uploaded through the app.');
}

export interface Actor {
  id: string;
  email: string;
}

const STALE_MESSAGE: Record<string, string> = {
  pending_payment: 'This booking has not been paid yet.',
  disputed: 'The money is frozen by a dispute. Quvex will decide it.',
  released: 'The money was already released to the agent.',
  refunded: 'This booking was already refunded.',
  cancelled: 'This booking was cancelled.',
};

export const escrowService = {
  /**
   * Starts a lodge purchase. A signed-in account is required (PRD 5.1). Admins cannot buy. The server prices it from the live listing and
   * the live fee rules, holds the lodge for `reservationMinutes`, and returns the Paystack page. The same idempotency key returns the same page.
   */
  async start(buyer: AuthContext, input: { lodgeId: string; contactName: string; contactPhone: string; idempotencyKey: string }): Promise<CheckoutStart> {
    if (buyer.role === 'admin') throw forbidden('Admin accounts cannot buy a lodge. Use a student account.');

    const existing = await repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (existing.buyer_id !== buyer.userId) throw conflict('This checkout key is already in use. Please try again.');
      if (existing.status === 'pending_payment' && existing.payment_status === 'pending' && existing.payment_url) {
        return { escrowId: existing.id, reference: existing.payment_reference, authorizationUrl: existing.payment_url, totalKobo: Number(existing.total_kobo) };
      }
      throw conflict('This booking was already completed or cancelled. Please start a new one.');
    }

    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw notConfigured();
    const settings = await settingsService.getAll();

    let started;
    try {
      started = await repo.start({
        lodgeId: input.lodgeId, buyerId: buyer.userId, buyerEmail: buyer.email, contactName: input.contactName, contactPhone: input.contactPhone,
        idempotencyKey: input.idempotencyKey, reference: `lgd_${randomUUID().replaceAll('-', '')}`,
        fees: { feePercentBps: settings.feePercentBps, feeFlatKobo: settings.feeFlatKobo }, reservationMinutes: settings.reservationMinutes, releaseDays: settings.lodgeAutoReleaseDays,
      });
    } catch (err) {
      if (isUnique(err)) throw conflict('Your payment is already being prepared. Please wait a moment and try again.');
      throw err;
    }
    if (!started.ok) {
      switch (started.reason) {
        case 'not_found': throw notFound('Lodge not found');
        case 'own_listing': throw forbidden('You cannot book your own lodge.');
        case 'taken': throw new AppError(409, 'LODGE_TAKEN', 'Another student has already secured this lodge.');
        case 'reserved': throw new AppError(409, 'LODGE_RESERVED', `Another student is paying for this lodge right now. Try again in ${settings.reservationMinutes} minutes.`);
        default: throw new AppError(409, 'LODGE_UNAVAILABLE', 'This lodge is not available any more.');
      }
    }
    if (started.totalKobo < 10_000) {
      await repo.cancelPending(started.escrowId, 'below_minimum');
      throw unprocessable('BELOW_MINIMUM', 'Bookings must be at least ₦100.');
    }

    try {
      const tx = await paystackFactory.create(secret).initialize({
        email: buyer.email, amountKobo: started.totalKobo, reference: started.reference, callbackUrl: `${config.APP_URL}/lodges/return`,
        metadata: { purpose: 'lodge', escrowId: started.escrowId },
      });
      await repo.setAuthorizationUrl(started.paymentId, tx.authorizationUrl);
      return { escrowId: started.escrowId, reference: started.reference, authorizationUrl: tx.authorizationUrl, totalKobo: started.totalKobo };
    } catch (err) {
      await repo.cancelPending(started.escrowId, 'payment_init_failed');
      throw paystackFailure(err);
    }
  },

  /** The buyer came back from Paystack. Asks Paystack and settles. Safe to repeat, and safe next to the webhook doing the same. */
  async verify(buyerId: string, reference: string): Promise<PayOutcome> {
    const escrow = await repo.findByReference(reference);
    if (!escrow || escrow.buyer_id !== buyerId) return { status: 'failed', escrowId: null, reference };
    if (['held', 'disputed', 'released', 'refunded'].includes(escrow.status)) return { status: 'paid', escrowId: escrow.id, reference };

    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw notConfigured();
    try {
      const tx = await paystackFactory.create(secret).verify(reference);
      return await settleEscrow(reference, { status: tx.status, amountKobo: tx.amountKobo, currency: tx.currency });
    } catch (err) {
      if (err instanceof PaystackError && err.status === 404) return { status: 'pending', escrowId: escrow.id, reference };
      throw err instanceof PaystackError ? paystackFailure(err) : err;
    }
  },

  // ------------------------------------------------------------------------------------- reading
  async view(auth: AuthContext, id: string): Promise<EscrowView> {
    const row = await repo.get(id);
    const party = row ? partyOf(row, auth) : null;
    if (!row || !party) throw notFound('Booking not found');
    const [events, dispute, settings, reviewRow] = await Promise.all([repo.events(id), repo.dispute(id), settingsService.getAll(), reviewsRepository.forEscrow(id)]);
    const hours = settings.reviewEditWindowHours;
    // the student can rate the agent once the lodge booking is released (they got the lodge, or Quvex ruled for the agent)
    const review = { view: ownReviewView(reviewRow, party, hours), canReview: party === 'buyer' && row.status === 'released' && !reviewRow, canEdit: party === 'buyer' && canEditReview(reviewRow, hours) };
    return toView(row, party, events, dispute, settings.lodgeAutoReleaseDays, review);
  },

  async listMine(userId: string, limit: number, cursor: string | undefined): Promise<{ items: EscrowSummary[]; nextCursor: string | null }> {
    return page(await repo.list({ kind: 'buyer', userId }, limit, cursor ? keyset(cursor) : null), 'buyer', limit);
  },

  async listForSeller(businessId: string, q: { status?: EscrowStatus | undefined; limit: number; cursor?: string | undefined }) {
    const [res, counts] = await Promise.all([repo.list({ kind: 'business', businessId, status: q.status }, q.limit, q.cursor ? keyset(q.cursor) : null), repo.counts({ businessId })]);
    return { ...page(res, 'seller', q.limit), counts };
  },

  // ------------------------------------------------------------------------------------- the buyer's and agent's actions
  /** "Confirm I got value": releases the money to the agent. Only the buyer, only while it is held. */
  async confirm(auth: AuthContext, id: string): Promise<EscrowView> {
    const row = await repo.get(id);
    if (!row || row.buyer_id !== auth.userId) throw notFound('Booking not found');
    const r = await repo.release(id, 'buyer_confirmed', auth.userId, 'buyer');
    if (r !== 'released') throw conflict(STALE_MESSAGE[(await repo.get(id))?.status ?? ''] ?? 'This booking can no longer be confirmed.');
    return this.view(auth, id);
  },

  async openDispute(auth: AuthContext, id: string, input: { reason: string; photos: string[] }): Promise<EscrowView> {
    const { row, party } = await this.partyOrThrow(auth, id);
    if (party === 'admin') throw forbidden('Admins decide disputes, they do not open them.');
    checkPhotos(input.photos, auth.userId);
    try {
      await repo.openDispute(id, auth.userId, party, input.reason, input.photos);
    } catch (err) {
      if ((err as Error).message?.includes('not_open')) throw conflict(row.status === 'held' ? 'This booking changed. Please reload.' : (STALE_MESSAGE[row.status] ?? 'A dispute can only be opened while the money is held.'));
      throw err;
    }
    return this.view(auth, id);
  },

  async addNote(auth: AuthContext, id: string, input: { body: string; photos: string[] }): Promise<EscrowView> {
    const { party } = await this.partyOrThrow(auth, id);
    checkPhotos(input.photos, auth.userId);
    if (!(await repo.addMessage(id, auth.userId, party, input.body, input.photos))) throw conflict('There is no open dispute on this booking.');
    return this.view(auth, id);
  },

  async withdrawDispute(auth: AuthContext, id: string): Promise<EscrowView> {
    const { party } = await this.partyOrThrow(auth, id);
    if (party === 'admin') throw forbidden('Only the person who opened the dispute can withdraw it.');
    const r = await repo.withdrawDispute(id, auth.userId, party);
    if (r === 'not_opener') throw forbidden('Only the person who opened the dispute can withdraw it.');
    if (r !== 'withdrawn') throw conflict('There is no open dispute to withdraw.');
    return this.view(auth, id);
  },

  async partyOrThrow(auth: AuthContext, id: string): Promise<{ row: EscrowRow; party: Party }> {
    const row = await repo.get(id);
    const party = row ? partyOf(row, auth) : null;
    if (!row || !party) throw notFound('Booking not found');
    return { row, party };
  },

  // ------------------------------------------------------------------------------------- admin
  async listAdmin(queue: 'disputed' | 'held' | 'refunds' | 'history', q: string | undefined, limit: number, cursor: string | undefined) {
    const [res, counts] = await Promise.all([repo.list({ kind: 'admin', queue, q }, limit, cursor ? keyset(cursor) : null), repo.counts({ admin: true })]);
    return { ...page(res, 'admin', limit), counts };
  },

  /** The admin decides an open dispute. The books are settled in one SQL transaction; the buyer's refund is then sent to Paystack (and retried if it fails). Audited. */
  async resolve(admin: Actor, id: string, input: { outcome: DisputeOutcome; refundKobo?: number | undefined; note: string | null }): Promise<EscrowView> {
    const row = await repo.get(id);
    if (!row) throw notFound('Booking not found');
    if (input.outcome === 'partial_refund') {
      const bad = refundAmountError(Number(row.total_kobo), input.refundKobo);
      if (bad) throw unprocessable('BAD_REFUND_AMOUNT', bad);
    }
    const res = await repo.resolve(id, input.outcome, input.outcome === 'partial_refund' ? (input.refundKobo ?? null) : null, admin.id, input.note);
    if (res.result === 'not_found') throw notFound('Booking not found');
    if (res.result === 'noop') throw conflict('This dispute was already decided or withdrawn. Please reload.');

    await auditRepository.record({
      actorId: admin.id, actorEmail: admin.email, action: 'escrow.resolve', entityType: 'escrow', entityId: id,
      details: { number: row.escrow_number, outcome: input.outcome, refundKobo: res.refundKobo, totalKobo: Number(row.total_kobo), ...(input.note ? { note: input.note } : {}) },
    });
    if (res.refundKobo > 0) await issueEscrowRefund(id);
    return this.view({ userId: admin.id, email: admin.email, role: 'admin', business: null }, id);
  },

  async retryRefund(admin: Actor, id: string): Promise<EscrowView> {
    const row = await repo.get(id);
    if (!row) throw notFound('Booking not found');
    if (row.refund_status !== 'failed' && row.refund_status !== 'pending') throw conflict('There is no refund waiting to be sent.');
    await auditRepository.record({ actorId: admin.id, actorEmail: admin.email, action: 'escrow.retry_refund', entityType: 'escrow', entityId: id, details: { number: row.escrow_number } });
    await issueEscrowRefund(id);
    return this.view({ userId: admin.id, email: admin.email, role: 'admin', business: null }, id);
  },

  // ------------------------------------------------------------------------------------- jobs
  /** Holds past their release date go to the agent. Disputed ones are never touched. Returns how many were released. */
  async autoRelease(limit = 100): Promise<number> {
    let n = 0;
    for (const id of await repo.dueForRelease(limit)) if ((await repo.release(id, 'auto_release', null, 'system')) === 'released') n += 1;
    return n;
  },

  /** Bookings still unpaid after the hold: ask Paystack. Paid → settle (the webhook may have been lost). Otherwise close the booking. */
  async reconcilePending(graceMinutes = 5): Promise<number> {
    const settings = await settingsService.getAll();
    const stale = await repo.stalePending(settings.reservationMinutes + graceMinutes);
    if (!stale.length) return 0;
    const secret = await paystackConfigService.getSecretKey();
    if (!secret) return 0;
    const paystack = paystackFactory.create(secret);
    let changed = 0;
    for (const s of stale) {
      try {
        const tx = await paystack.verify(s.reference);
        if (tx.status === 'success') {
          await settleEscrow(s.reference, { status: tx.status, amountKobo: tx.amountKobo, currency: tx.currency });
          changed += 1;
        } else if (!['ongoing', 'pending', 'queued'].includes(tx.status) && (await repo.cancelPending(s.id, 'payment_timeout'))) changed += 1;
      } catch (err) {
        if (err instanceof PaystackError && err.status === 404 && (await repo.cancelPending(s.id, 'payment_timeout'))) changed += 1;
        // other errors: try again next sweep
      }
    }
    return changed;
  },

  /** Decided refunds that never left (the server stopped in between) are sent now. */
  async sendStuckRefunds(): Promise<number> {
    let n = 0;
    for (const id of await repo.refundsNotSent(2)) if ((await issueEscrowRefund(id)) !== 'skipped') n += 1;
    return n;
  },

  expireListings: () => repo.expireListings(),
};

function keyset(raw: string) {
  const k = decodeKeyset(raw);
  return { t: k.t, id: k.id };
}

function page(res: { rows: EscrowRow[]; hasMore: boolean }, party: Party, _limit: number) {
  const last = res.rows.at(-1);
  return { items: res.rows.map((r) => toSummary(r, party)), nextCursor: res.hasMore && last ? encodeKeyset({ t: last.cursor_text, id: last.id }) : null };
}
