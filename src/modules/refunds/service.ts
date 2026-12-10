import { config } from '../../config/index.js';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { formatKobo } from '../../lib/money.js';
import { paystackFailure } from '../../providers/paystack/index.js';
import { auditRepository } from '../audit/repository.js';
import { buyerRole } from '../orders/access.js';
import type { BuyerAccess } from '../orders/access.js';
import { paystackConfigService, paystackFactory } from '../payments/paystack.service.js';
import { settingsService } from '../settings/service.js';
import type { RefundSelection } from './math.js';
import { refundsRepository as repo } from './repository.js';
import type { RefundRow } from './repository.js';
import type { AdminRefundView, DeciderRole, RefundView } from './types.js';

export interface Actor {
  id: string;
  email: string;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Can the buyer take this to an admin now? After a seller rejection, or when the seller has been silent for too long. */
export function canEscalate(r: Pick<RefundRow, 'status' | 'decided_role' | 'created_at'>, sellerResponseDays: number, now = Date.now()): boolean {
  if (r.status === 'rejected') return r.decided_role === 'seller';
  if (r.status === 'requested') return now > r.created_at.getTime() + sellerResponseDays * 86_400_000;
  return false;
}

export function toView(r: RefundRow, sellerResponseDays: number): RefundView {
  return {
    id: r.id, orderId: r.order_id, orderNumber: r.order_number, source: r.source, status: r.status, reason: r.reason, photos: r.photos, items: r.items,
    amountKobo: Number(r.amount_kobo), restock: r.restock, decidedRole: r.decided_role, decisionNote: r.decision_note, decidedAt: iso(r.decided_at),
    escalatedAt: iso(r.escalated_at), escalationNote: r.escalation_note, failureReason: r.failure_reason, createdAt: r.created_at.toISOString(), refundedAt: iso(r.refunded_at),
    can: { sellerDecide: r.status === 'requested', escalate: canEscalate(r, sellerResponseDays) },
  };
}

export const toAdminView = (r: RefundRow, sellerResponseDays: number): AdminRefundView => ({ ...toView(r, sellerResponseDays), storeName: r.store_name, buyerEmail: r.buyer_email });

/** Evidence photos must sit in the caller's own folder of the refund-evidence bucket. Guests have no folder, so no photos. */
function checkPhotos(photos: readonly string[], userId: string | null) {
  if (!photos.length) return;
  if (!userId) throw unprocessable('PHOTOS_NEED_ACCOUNT', 'Sign in to attach photos to a refund request.');
  const prefix = `${config.SUPABASE_URL ?? ''}/storage/v1/object/public/refund-evidence/${userId}/`;
  if (!config.SUPABASE_URL || !photos.every((u) => u.startsWith(prefix))) throw badRequest('Photos must be uploaded through the app.');
}

export const refundsService = {
  /** The buyer (account or order link) asks for a refund of some items. Held to the refund window. */
  async request(access: BuyerAccess, orderId: string, input: { items: RefundSelection[]; reason: string; photos: string[] }): Promise<RefundView> {
    const order = await repo.orderContext(orderId);
    if (!order) throw notFound('Order not found');
    const role = buyerRole(order, access);
    checkPhotos(input.photos, access.auth?.userId ?? null);

    const settings = await settingsService.getAll();
    const made = await repo.create({
      orderId, source: 'buyer', requestedBy: role === 'buyer' ? access.auth?.userId ?? order.buyerId : null, requesterEmail: order.buyerEmail,
      reason: input.reason, photos: input.photos, selection: input.items, windowDays: settings.refundWindowDays,
    });
    if (!made.ok) throw made.code === 'INVALID_SELECTION' ? badRequest(made.message) : unprocessable(made.code, made.message);
    return toView((await repo.get(made.id))!, settings.refundSellerResponseDays);
  },

  /** The store owner answers: approve (Paystack is asked to return the money) or reject with a reason the buyer sees. */
  async sellerDecide(businessId: string, actor: Actor, refundId: string, decision: { approve: true; restock: boolean } | { approve: false; reason: string }): Promise<RefundView> {
    const r = await repo.get(refundId);
    if (!r || r.business_id !== businessId) throw notFound('Refund not found');
    if (r.status !== 'requested') throw conflict('This refund request was already answered.');

    if (!decision.approve) {
      const prev = await repo.transition(refundId, ['requested'], 'rejected', { decide: true, decidedBy: actor.id, decidedRole: 'seller', decisionNote: decision.reason }, { kind: 'refund_rejected', message: `Refund declined by the seller: ${decision.reason}`, actorId: actor.id, actorRole: 'seller' });
      if (!prev) throw conflict('This refund request was already answered.');
    } else {
      await this.issue(refundId, { id: actor.id, role: 'seller' }, decision.restock, null);
    }
    return toView((await repo.get(refundId))!, (await settingsService.getAll()).refundSellerResponseDays);
  },

  /** The buyer takes a rejected (or unanswered) request to the platform admin. */
  async escalate(access: BuyerAccess, refundId: string, note: string | null): Promise<RefundView> {
    const r = await repo.get(refundId);
    if (!r) throw notFound('Refund not found');
    const role = buyerRole({ buyerId: r.buyer_id, checkoutId: r.checkout_id }, access);
    const settings = await settingsService.getAll();
    if (!canEscalate(r, settings.refundSellerResponseDays)) {
      throw unprocessable('CANNOT_ESCALATE', r.status === 'requested' ? `The seller has ${settings.refundSellerResponseDays} days to answer before you can escalate.` : 'This refund cannot be escalated.');
    }
    const prev = await repo.transition(refundId, ['requested', 'rejected'], 'escalated', { escalate: true, escalationNote: note }, { kind: 'refund_escalated', message: 'Refund escalated to Quvex for review', actorId: access.auth?.userId ?? null, actorRole: role });
    if (!prev) throw conflict('This refund request changed. Please reload.');
    return toView((await repo.get(refundId))!, settings.refundSellerResponseDays);
  },

  /** Admin decision on a request that is waiting (requested, escalated) or one that failed to start. Audited. */
  async adminDecide(actor: Actor, refundId: string, decision: { approve: true; restock: boolean; note?: string | undefined } | { approve: false; reason: string }): Promise<AdminRefundView> {
    const r = await repo.get(refundId);
    if (!r) throw notFound('Refund not found');
    if (!['requested', 'escalated', 'failed'].includes(r.status)) throw conflict('This refund can no longer be decided.');

    if (!decision.approve) {
      if (r.status === 'failed') throw conflict('A refund that failed to start can only be retried.');
      const prev = await repo.transition(refundId, ['requested', 'escalated'], 'rejected', { decide: true, decidedBy: actor.id, decidedRole: 'admin', decisionNote: decision.reason }, { kind: 'refund_rejected', message: `Refund declined by Quvex: ${decision.reason}`, actorId: actor.id, actorRole: 'admin' });
      if (!prev) throw conflict('This refund request changed. Please reload.');
    } else {
      await this.issue(refundId, { id: actor.id, role: 'admin' }, decision.restock, decision.note ?? null);
    }
    await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: decision.approve ? 'refund.admin_approve' : 'refund.admin_reject', entityType: 'refund', entityId: refundId, details: { orderNumber: r.order_number, amountKobo: Number(r.amount_kobo), ...(decision.approve ? {} : { reason: decision.reason }) } });
    const settings = await settingsService.getAll();
    return toAdminView((await repo.get(refundId))!, settings.refundSellerResponseDays);
  },

  /** Admin refunds an order directly: chosen items, or everything still left. Not held to the refund window. Audited. */
  async adminDirect(actor: Actor, orderId: string, input: { items?: RefundSelection[] | undefined; reason: string; restock: boolean }): Promise<AdminRefundView> {
    const order = await repo.orderContext(orderId);
    if (!order) throw notFound('Order not found');
    const made = await repo.create({ orderId, source: 'admin', requestedBy: actor.id, requesterEmail: order.buyerEmail, reason: input.reason, photos: [], selection: input.items ?? 'all', restock: input.restock, windowDays: null });
    if (!made.ok) throw made.code === 'INVALID_SELECTION' ? badRequest(made.message) : unprocessable(made.code, made.message);
    await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'refund.admin_direct', entityType: 'refund', entityId: made.id, details: { orderNumber: order.orderNumber, amountKobo: made.amountKobo, reason: input.reason } });
    await this.issue(made.id, { id: actor.id, role: 'admin' }, input.restock, input.reason);
    return toAdminView((await repo.get(made.id))!, (await settingsService.getAll()).refundSellerResponseDays);
  },

  /**
   * Stock ran out between the payment and settlement, so the orders were cancelled: return every kobo.
   * A failure to START the refund leaves it as `failed`, which lands in the admin queue to retry. Never throws.
   */
  async refundCancelledOrders(orders: Array<{ id: string; orderNumber: string; buyerEmail: string }>, _reference: string): Promise<void> {
    for (const o of orders) {
      try {
        const made = await repo.create({ orderId: o.id, source: 'system', requestedBy: null, requesterEmail: o.buyerEmail, reason: 'An item sold out while the buyer was paying', photos: [], selection: 'all', restock: false, windowDays: null, allowCancelled: true });
        if (made.ok) await this.issue(made.id, { id: null, role: 'system' }, false, null);
      } catch {
        // already marked failed inside issue(); the admin queue shows it
      }
    }
  },

  /**
   * Claims the request (so it cannot start twice) and asks Paystack to return the money. 'processing' until the webhook confirms.
   * When Paystack refuses: a buyer's request goes back to where it was (the seller may try again); an admin or system refund becomes
   * `failed` and waits in the admin queue.
   */
  async issue(refundId: string, by: { id: string | null; role: DeciderRole }, restock: boolean, note: string | null): Promise<void> {
    const r = await repo.get(refundId);
    if (!r) throw notFound('Refund not found');
    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw new AppError(503, 'PAYSTACK_NOT_CONFIGURED', 'Payments are not set up, so a refund cannot be sent.');

    const previous = await repo.transition(refundId, ['requested', 'escalated', 'failed'], 'processing', { decide: true, decidedBy: by.id, decidedRole: by.role, decisionNote: note, restock },
      { kind: 'refund_approved', message: `Refund of ${formatKobo(Number(r.amount_kobo))} approved, sending to the buyer`, actorId: by.id, actorRole: by.role });
    if (!previous) throw conflict('This refund was already handled.');

    try {
      const created = await paystackFactory.create(secret).refund({
        transactionReference: r.payment_reference, amountKobo: Number(r.amount_kobo),
        merchantNote: `Quvex ${r.order_number} refund (${r.source})`, customerNote: r.reason.slice(0, 200),
      });
      await repo.setGateway(refundId, created.id);
      if (created.status === 'processed') await repo.finalize(refundId);
    } catch (err) {
      const reason = (err as Error).message?.slice(0, 300) ?? 'Paystack refused the refund';
      const back = r.source === 'buyer' && previous !== 'failed' ? previous : 'failed';
      await repo.transition(refundId, ['processing'], back, { failureReason: reason }, { kind: 'refund_failed', message: 'The refund could not be started. It will be retried by Quvex', actorId: null, actorRole: 'system' });
      if (r.source === 'buyer') throw paystackFailure(err);
      throw paystackFailure(err);
    }
  },

  /** Webhook: refund.processed. Finds the refund Paystack means and completes it. */
  async onProcessed(data: { id?: number | string; transaction_reference?: string; amount?: number }): Promise<'processed' | 'ignored'> {
    const r = await repo.findProcessing({ gatewayRefundId: data.id !== undefined ? String(data.id) : undefined, paymentReference: data.transaction_reference, amountKobo: data.amount });
    if (!r) return 'ignored';
    return (await repo.finalize(r.id)) ? 'processed' : 'ignored';
  },

  /** Webhook: refund.failed. Paystack could not return the money: the admin queue shows it with the reason. */
  async onFailed(data: { id?: number | string; transaction_reference?: string; amount?: number; status?: string }): Promise<'processed' | 'ignored'> {
    const r = await repo.findProcessing({ gatewayRefundId: data.id !== undefined ? String(data.id) : undefined, paymentReference: data.transaction_reference, amountKobo: data.amount });
    if (!r) return 'ignored';
    const prev = await repo.transition(r.id, ['processing'], 'failed', { failureReason: 'Paystack could not return the money to the buyer' }, { kind: 'refund_failed', message: 'The refund could not be completed and is being looked into by Quvex', actorId: null, actorRole: 'system' });
    return prev ? 'processed' : 'ignored';
  },

  async listAdmin(queue: 'needs_decision' | 'open' | 'history', limit: number, cursor: string | undefined) {
    const [{ rows, nextCursor }, settings] = await Promise.all([repo.listAdmin(queue, limit, cursor), settingsService.getAll()]);
    return { items: rows.map((r) => toAdminView(r, settings.refundSellerResponseDays)), nextCursor };
  },

  forbiddenUnlessOwner(businessId: string, r: RefundRow | null) {
    if (!r || r.business_id !== businessId) throw forbidden();
  },
};
