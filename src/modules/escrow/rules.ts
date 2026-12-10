import type { DisputeView, EscrowStatus, Party, RefundStatus } from './types.js';

/**
 * What each side may do right now. One place, used by the service to answer and to guard, and mirrored by the screens through `can`.
 *  - confirm        the buyer, while the money is held (not while frozen by a dispute)
 *  - openDispute    the buyer or the agent, while the money is held
 *  - withdrawDispute only whoever opened the open dispute
 *  - addNote        either side (and the admin) while a dispute is open
 *  - resolve        the admin, while a dispute is open
 *  - retryRefund    the admin, when the refund to the buyer did not start or failed
 */
export function capabilities(status: EscrowStatus, party: Party, dispute: Pick<DisputeView, 'status' | 'openedByRole'> | null, refundStatus: RefundStatus) {
  const open = dispute?.status === 'open';
  return {
    confirm: party === 'buyer' && status === 'held',
    openDispute: (party === 'buyer' || party === 'seller') && status === 'held',
    withdrawDispute: open && status === 'disputed' && party !== 'admin' && dispute?.openedByRole === party,
    addNote: open && status === 'disputed',
    resolve: party === 'admin' && open && status === 'disputed',
    retryRefund: party === 'admin' && (refundStatus === 'failed' || refundStatus === 'pending'),
  };
}

/** A partial refund must be a real part: above zero and below the whole. Returns an error message, or null when fine. */
export function refundAmountError(totalKobo: number, refundKobo: number | undefined): string | null {
  if (refundKobo === undefined) return 'Enter the amount to refund';
  if (!Number.isSafeInteger(refundKobo) || refundKobo <= 0) return 'The refund must be more than zero';
  if (refundKobo >= totalKobo) return 'A partial refund must be less than the full amount. Choose a full refund instead';
  return null;
}

/** The platform fee on the seller's kept share, in integer kobo. The same maths as post_escrow_release in SQL (floor, no rounding up). */
export function keptFeeKobo(platformFeeKobo: number, keptKobo: number, totalKobo: number): number {
  return Number((BigInt(platformFeeKobo) * BigInt(keptKobo)) / BigInt(totalKobo));
}
