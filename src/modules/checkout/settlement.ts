import { auditRepository } from '../audit/repository.js';
import { paymentsRepository } from '../payments/repository.js';
import { refundsService } from '../refunds/service.js';
import { checkoutRepository as repo } from './repository.js';
import type { PayOutcome } from './types.js';

export interface GatewayResult {
  /** Paystack's transaction status: success, failed, abandoned, reversed, ongoing, pending, queued */
  status: string;
  amountKobo: number;
  currency: string;
}

/**
 * Settles the payment of a checkout from what Paystack says. The ONE function both the webhook and the verify fallback call,
 * so it must be safe to run any number of times, in any order, at the same time:
 *  - paid  : payment marked paid, stock deducted and every order moved to paid in one transaction
 *  - short : if the shelf cannot cover the order any more, the orders are cancelled and the buyer is refunded in full
 *  - failed: holds released, orders cancelled
 *  - anything else (abandoned, ongoing, pending): left alone, the buyer may still pay
 */
export async function settleCheckout(reference: string, gateway: GatewayResult): Promise<PayOutcome & { reason?: 'out_of_stock' }> {
  const checkout = await repo.findByReference(reference);
  if (!checkout) return { status: 'failed', checkoutId: null, reference };
  const base = { checkoutId: checkout.id, reference };

  if (gateway.status === 'failed' || gateway.status === 'reversed') {
    if (checkout.status === 'paid') return { ...base, status: 'paid' };
    await repo.cancel(checkout.id, 'payment_failed');
    return { ...base, status: 'failed' };
  }
  if (gateway.status !== 'success') return { ...base, status: checkout.status === 'paid' ? 'paid' : 'pending' };

  // A checkout we already cancelled and refunded because stock ran out stays that way, however often the webhook repeats.
  if (checkout.status === 'cancelled' && checkout.cancel_reason === 'out_of_stock_after_payment') return { ...base, status: 'failed', reason: 'out_of_stock' };

  // Money arrived. It must be exactly what we asked for, in naira, or a human has to look.
  if (gateway.currency !== 'NGN' || gateway.amountKobo !== Number(checkout.total_kobo)) {
    await auditRepository.record({
      actorId: null, action: 'payment.amount_mismatch', entityType: 'checkout', entityId: checkout.id,
      details: { reference, expectedKobo: Number(checkout.total_kobo), paidKobo: gateway.amountKobo, currency: gateway.currency },
    });
    return { ...base, status: 'failed' };
  }

  await paymentsRepository.settle(reference, 'success');
  const result = await repo.fulfil(checkout.id);

  if (result === 'out_of_stock') {
    const cancelled = await repo.cancelPaidCheckout(checkout.id);
    await refundsService.refundCancelledOrders(cancelled, reference);
    return { ...base, status: 'failed', reason: 'out_of_stock' };
  }
  if (result === 'missing') return { checkoutId: null, reference, status: 'failed' };
  return { ...base, status: 'paid' };
}
