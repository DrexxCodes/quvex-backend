import type { Block, DayState, DayTotals } from './types.js';

/**
 * State of a calendar day (PRD 5.8.1). A freeze wins over everything. Otherwise:
 *  withdrawable: money past the hold, nothing left waiting; pending: everything still waiting (hold or held by an open refund);
 *  partial: some of each; withdrawn: all paid out. null: nothing to show (a day that nets to zero, for example a fully refunded sale).
 */
export function dayState(t: Pick<DayTotals, 'withdrawableKobo' | 'pendingKobo' | 'heldKobo' | 'withdrawnKobo'>, frozen: boolean): DayState | null {
  if (frozen) return 'frozen';
  const withdrawable = t.withdrawableKobo > 0;
  const waiting = t.pendingKobo + t.heldKobo > 0;
  if (withdrawable && waiting) return 'partial';
  if (withdrawable) return 'withdrawable';
  if (waiting) return 'pending';
  if (t.withdrawnKobo > 0) return 'withdrawn';
  return null;
}

export interface BlockInput {
  businessStatus: 'pending' | 'active' | 'suspended' | 'banned';
  pinSet: boolean;
  pinLockedUntil: string | null;
  /** The wallet owes money (a refund of paid-out earnings): withdrawals wait until later sales cover it. */
  owing: boolean;
  freeze: { reason: string } | null;
  futureDay?: boolean;
  /** Left out when only the account-level rules are wanted (the summary). */
  amountKobo?: number;
  minKobo?: number;
}

const STATUS_MESSAGE = {
  pending: 'Your store is awaiting approval, so you cannot withdraw yet.',
  suspended: 'Your business is suspended, so you cannot withdraw.',
  banned: 'Your business has been banned.',
} as const;

/** The first rule that stops a withdrawal, or null. The backend runs this on every attempt; the screen only displays it. */
export function withdrawBlock(i: BlockInput): Block | null {
  if (i.businessStatus !== 'active') return { code: 'business_status', message: STATUS_MESSAGE[i.businessStatus] };
  if (i.futureDay) return { code: 'future_day', message: 'You can only withdraw earnings from days that have started.' };
  if (i.freeze) return { code: 'payout_frozen', message: `Payouts are frozen: ${i.freeze.reason}` };
  if (!i.pinSet) return { code: 'pin_not_set', message: 'Set up your transaction PIN and security questions before your first withdrawal.' };
  if (i.pinLockedUntil) return { code: 'pin_locked', message: 'Withdrawals are locked after too many wrong PINs.' };
  if (i.owing) return { code: 'balance_negative', message: 'A refund took back money you already withdrew. Withdrawals open again once new sales cover it.' };
  if (i.amountKobo !== undefined) {
    if (i.amountKobo <= 0) return { code: 'nothing_to_withdraw', message: 'There is nothing to withdraw for this day right now.' };
    if (i.minKobo !== undefined && i.amountKobo < i.minKobo) return { code: 'below_minimum', message: 'This is below the minimum withdrawal.' };
  }
  return null;
}
