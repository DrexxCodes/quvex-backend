import { paystackConfigService, paystackFactory } from '../payments/paystack.service.js';
import { escrowRepository as repo } from './repository.js';

/**
 * Sends the buyer's refund to Paystack. Never throws: a failure is stored on the escrow (`refund_status = failed`, with the reason)
 * and shows in the admin queue with a Retry button. Only one caller can claim a refund, so it is never sent twice.
 * The result arrives later as the refund.processed webhook (see `onRefundProcessed`).
 */
export async function issueEscrowRefund(escrowId: string): Promise<'sent' | 'done' | 'failed' | 'skipped'> {
  const claim = await repo.claimRefund(escrowId);
  if (!claim) return 'skipped';
  try {
    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw new Error('Payments are not set up, so the refund could not be sent');
    const created = await paystackFactory.create(secret).refund({
      transactionReference: claim.reference,
      amountKobo: claim.amountKobo,
      merchantNote: `Quvex lodge ${claim.number} refund`,
      customerNote: 'Refund for your Quvex lodge booking',
    });
    await repo.setRefundGateway(escrowId, created.id);
    if (created.status === 'processed') {
      await repo.finishRefund(escrowId);
      return 'done';
    }
    return 'sent';
  } catch (err) {
    await repo.failRefund(escrowId, (err as Error).message?.slice(0, 300) || 'Paystack refused the refund');
    return 'failed';
  }
}

/** Webhook refund.processed: finds the escrow Paystack means and completes it. */
export async function onEscrowRefundProcessed(data: { id?: number | string | undefined; transaction_reference?: string | undefined }): Promise<'processed' | 'ignored'> {
  const id = await repo.findProcessingRefund({ gatewayRefundId: data.id !== undefined ? String(data.id) : undefined, paymentReference: data.transaction_reference });
  if (!id) return 'ignored';
  return (await repo.finishRefund(id)) ? 'processed' : 'ignored';
}

/** Webhook refund.failed: the admin queue shows it with the reason. */
export async function onEscrowRefundFailed(data: { id?: number | string | undefined; transaction_reference?: string | undefined }): Promise<'processed' | 'ignored'> {
  const id = await repo.findProcessingRefund({ gatewayRefundId: data.id !== undefined ? String(data.id) : undefined, paymentReference: data.transaction_reference });
  if (!id) return 'ignored';
  await repo.failRefund(id, 'Paystack could not return the money to the buyer');
  return 'processed';
}
