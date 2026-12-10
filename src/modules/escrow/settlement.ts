import { auditRepository } from '../audit/repository.js';
import { paymentsRepository } from '../payments/repository.js';
import { issueEscrowRefund } from './refund.js';
import { escrowRepository as repo } from './repository.js';
import type { PayOutcome } from './types.js';

export interface GatewayResult {
  /** Paystack's transaction status: success, failed, abandoned, reversed, ongoing, pending, queued */
  status: string;
  amountKobo: number;
  currency: string;
}

/**
 * Settles a lodge payment from what Paystack says. The ONE function the webhook, the verify fallback and the reconcile job all call,
 * so it is safe to run any number of times, in any order, at the same time:
 *  - paid   : payment marked paid and the money held in escrow (the lodge becomes rented)
 *  - taken  : someone else's money is already in escrow for this lodge, so this buyer is refunded in full
 *  - failed : the booking is closed
 *  - other  : (abandoned, ongoing, pending) left alone, the buyer may still pay
 */
export async function settleEscrow(reference: string, gateway: GatewayResult): Promise<PayOutcome> {
  const escrow = await repo.findByReference(reference);
  if (!escrow) return { status: 'failed', escrowId: null, reference };
  const base = { escrowId: escrow.id, reference };
  const isPaid = ['held', 'disputed', 'released', 'refunded'].includes(escrow.status);

  if (gateway.status === 'failed' || gateway.status === 'reversed') {
    if (isPaid) return { ...base, status: 'paid' };
    await repo.cancelPending(escrow.id, 'payment_failed');
    return { ...base, status: 'failed' };
  }
  if (gateway.status !== 'success') return { ...base, status: isPaid ? 'paid' : 'pending' };
  if (isPaid) return { ...base, status: 'paid' };
  if (escrow.status === 'cancelled' && escrow.cancel_reason === 'listing_taken_after_payment') return { ...base, status: 'failed', reason: 'listing_taken' };

  // Money arrived. It must be exactly what we asked for, in naira, or a human has to look.
  if (gateway.currency !== 'NGN' || gateway.amountKobo !== Number(escrow.total_kobo)) {
    await auditRepository.record({
      actorId: null, action: 'payment.amount_mismatch', entityType: 'escrow', entityId: escrow.id,
      details: { reference, expectedKobo: Number(escrow.total_kobo), paidKobo: gateway.amountKobo, currency: gateway.currency },
    });
    return { ...base, status: 'failed' };
  }

  await paymentsRepository.settle(reference, 'success');
  const result = await repo.fund(escrow.id);
  if (result === 'listing_taken') {
    await repo.markTakenForRefund(escrow.id);
    await issueEscrowRefund(escrow.id);
    return { ...base, status: 'failed', reason: 'listing_taken' };
  }
  if (result === 'missing') return { status: 'failed', escrowId: null, reference };
  return { ...base, status: 'paid' };
}
