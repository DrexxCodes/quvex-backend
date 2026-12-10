import { auditRepository } from '../audit/repository.js';
import { settleCheckout } from '../checkout/settlement.js';
import { onEscrowRefundFailed, onEscrowRefundProcessed } from '../escrow/refund.js';
import { settleEscrow } from '../escrow/settlement.js';
import { paymentsRepository } from '../payments/repository.js';
import { refundsService } from '../refunds/service.js';
import { walletService } from '../wallet/service.js';
import { webhooksRepository as repo } from './repository.js';

type Data = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

/** What happened to an event: 'ignored' is not an error (an event type we do not care about, or a reference that is not ours). */
async function handle(type: string, data: Data): Promise<'processed' | 'ignored'> {
  if (type === 'charge.success') {
    const reference = str(data.reference);
    const amount = num(data.amount);
    if (!reference || amount === undefined) return 'ignored';
    const payment = await paymentsRepository.findByReference(reference);
    if (!payment) return 'ignored';

    if (payment.purpose === 'order') {
      await settleCheckout(reference, { status: 'success', amountKobo: amount, currency: str(data.currency) ?? '' });
      return 'processed';
    }
    if (payment.purpose === 'lodge') {
      await settleEscrow(reference, { status: 'success', amountKobo: amount, currency: str(data.currency) ?? '' });
      return 'processed';
    }
    // Publishing fee: only credit exactly what we asked for.
    if (amount !== payment.amountKobo || str(data.currency) !== 'NGN') {
      await paymentsRepository.markFailed(reference, 'amount_mismatch');
      await auditRepository.record({ actorId: null, action: 'payment.amount_mismatch', entityType: 'payment', entityId: payment.id, details: { reference, expectedKobo: payment.amountKobo, paidKobo: amount } });
      return 'processed';
    }
    await paymentsRepository.settle(reference, 'success');
    return 'processed';
  }

  if (type === 'refund.processed') {
    // a lodge escrow refund first, then an order refund
    if ((await onEscrowRefundProcessed(refundData(data))) === 'processed') return 'processed';
    return refundsService.onProcessed(refundData(data));
  }
  if (type === 'refund.failed') {
    if ((await onEscrowRefundFailed(refundData(data))) === 'processed') return 'processed';
    return refundsService.onFailed(refundData(data));
  }
  if (type === 'transfer.success' || type === 'transfer.failed' || type === 'transfer.reversed') {
    return walletService.onTransferEvent(type, { reference: str(data.reference), transfer_code: str(data.transfer_code), reason: str(data.reason) });
  }
  return 'ignored';
}

/** Paystack's refund payload carries the refund id, the original transaction reference and the amount. */
function refundData(data: Data) {
  return {
    id: (typeof data.id === 'number' || typeof data.id === 'string' ? data.id : undefined) as number | string | undefined,
    transaction_reference: str(data.transaction_reference) ?? str((data.transaction as Data | undefined)?.reference),
    amount: num(data.amount),
  };
}

export const webhooksService = {
  /** Runs one stored event. Never throws: a failure is recorded and the retry job picks it up. */
  async process(id: string): Promise<void> {
    const event = await repo.claim(id);
    if (!event) return;
    try {
      const result = await handle(event.payload.event, event.payload.data ?? {});
      await repo.finish(id, result);
    } catch (err) {
      await repo.fail(id, (err as Error).message ?? 'unknown error');
    }
  },

  async retryDue(limit = 20): Promise<number> {
    const ids = await repo.retryable(limit);
    for (const id of ids) await this.process(id);
    return ids.length;
  },
};
