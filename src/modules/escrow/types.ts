export const ESCROW_STATUSES = ['pending_payment', 'held', 'disputed', 'released', 'refunded', 'cancelled'] as const;
export type EscrowStatus = (typeof ESCROW_STATUSES)[number];

export type Party = 'buyer' | 'seller' | 'admin';
export type RefundStatus = 'none' | 'pending' | 'processing' | 'done' | 'failed';
export type DisputeOutcome = 'release' | 'partial_refund' | 'refund';

export const DISPUTE_PHOTO_LIMIT = 4;

export interface EscrowEvent {
  id: string;
  kind: string;
  message: string;
  actorRole: string | null;
  createdAt: string;
}

export interface DisputeMessage {
  id: string;
  authorRole: Party;
  body: string;
  photos: string[];
  createdAt: string;
}

export interface DisputeView {
  id: string;
  status: 'open' | 'resolved' | 'withdrawn';
  openedByRole: 'buyer' | 'seller';
  reason: string;
  outcome: DisputeOutcome | null;
  refundKobo: number;
  resolutionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
  messages: DisputeMessage[];
}

export interface EscrowSummary {
  id: string;
  number: string;
  status: EscrowStatus;
  title: string;
  coverUrl: string | null;
  totalKobo: number;
  createdAt: string;
  releaseAt: string | null;
  refundStatus: RefundStatus;
  storeName: string;
  /** Seller and admin lists show who paid. */
  buyerEmail?: string;
}

export interface EscrowView extends EscrowSummary {
  party: Party;
  listing: { id: string | null; slug: string | null; location: string };
  amounts: { annualRentKobo: number; cautionFeeKobo: number; agencyFeeKobo: number; subtotalKobo: number; serviceFeeKobo: number; totalKobo: number };
  feeMode: 'absorb' | 'pass';
  /** Seller and admin only. */
  platformFeeKobo?: number;
  sellerNetKobo?: number;
  paidAt: string | null;
  disputedAt: string | null;
  releasedAt: string | null;
  resolvedAt: string | null;
  resolution: string | null;
  releasedKobo: number;
  refundedKobo: number;
  refundFailure: string | null;
  agent: { storeName: string; username: string; badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null; phone: string | null; whatsapp: string | null };
  buyer: { name: string; email: string; phone: string };
  events: EscrowEvent[];
  dispute: DisputeView | null;
  autoReleaseDays: number;
  can: { confirm: boolean; openDispute: boolean; withdrawDispute: boolean; addNote: boolean; resolve: boolean; retryRefund: boolean };
}

export interface CheckoutStart {
  escrowId: string;
  reference: string;
  authorizationUrl: string;
  totalKobo: number;
}

export interface PayOutcome {
  status: 'paid' | 'pending' | 'failed';
  escrowId: string | null;
  reference: string;
  reason?: 'listing_taken';
}
