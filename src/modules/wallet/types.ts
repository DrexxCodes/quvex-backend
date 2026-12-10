import type { FeeTier } from '../../lib/payout-fee.js';

export type DayState = 'withdrawable' | 'pending' | 'partial' | 'withdrawn' | 'frozen';
export type FreezeScope = 'seller_day' | 'global_day' | 'payout_date';
export type WithdrawalStatus = 'pending_approval' | 'processing' | 'success' | 'failed' | 'reversed' | 'rejected';
export type LedgerKind =
  | 'sale' | 'platform_fee' | 'refund' | 'refund_fee_reversal' | 'upload_fee'
  | 'payout' | 'payout_fee' | 'payout_fee_cost' | 'payout_reversal' | 'payout_fee_cost_reversal';

export interface Actor {
  id: string;
  email: string;
}

export interface DayTotals {
  day: string;
  orders: number;
  grossKobo: number;
  feesKobo: number;
  refundsKobo: number;
  netKobo: number;
  withdrawableKobo: number;
  pendingKobo: number;
  heldKobo: number;
  withdrawnKobo: number;
  unlocksAt: string | null;
}

export interface Balances {
  withdrawableKobo: number;
  pendingKobo: number;
  heldKobo: number;
  withdrawnKobo: number;
  /** What the seller really holds now (released money, payouts taken off). Negative means they owe after a refund of paid-out money. */
  availableKobo: number;
  balanceKobo: number;
}

export interface FreezeRow {
  id: string;
  scope: FreezeScope;
  businessId: string | null;
  storeName: string | null;
  day: string | null;
  dateFrom: string | null;
  dateTo: string | null;
  reason: string;
  createdAt: string;
  liftedAt: string | null;
  liftReason: string | null;
}

export interface WithdrawalRow {
  id: string;
  businessId: string;
  storeName: string;
  saleDay: string;
  amountKobo: number;
  feeKobo: number;
  feePayer: 'platform' | 'seller';
  payoutKobo: number;
  status: WithdrawalStatus;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  recipientCode: string | null;
  reference: string;
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface BankAccount {
  id: string;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  recipientCode: string | null;
}

export interface FeeConfig {
  tiers: FeeTier[];
  flatOverrideKobo: number | null;
}

/** Why a withdrawal is not possible right now. The backend decides; the UI only shows the reason. */
export type BlockCode = 'business_status' | 'payout_frozen' | 'pin_not_set' | 'pin_locked' | 'balance_negative' | 'below_minimum' | 'nothing_to_withdraw' | 'future_day';
export interface Block {
  code: BlockCode;
  message: string;
}
