export const REFUND_STATUSES = ['requested', 'rejected', 'escalated', 'processing', 'refunded', 'failed', 'withdrawn'] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

/** Statuses that hold units of an order: no second request may claim them. A rejected or withdrawn request releases them. */
export const CLAIMING_STATUSES: readonly RefundStatus[] = ['requested', 'escalated', 'processing', 'refunded'];

export type RefundSource = 'buyer' | 'admin' | 'system';
export type DeciderRole = 'seller' | 'admin' | 'system';

export interface RefundItem {
  orderItemId: string;
  quantity: number;
  title: string;
}

export interface RefundView {
  id: string;
  orderId: string;
  orderNumber: string;
  source: RefundSource;
  status: RefundStatus;
  reason: string;
  photos: string[];
  items: RefundItem[];
  amountKobo: number;
  restock: boolean;
  decidedRole: DeciderRole | null;
  decisionNote: string | null;
  decidedAt: string | null;
  escalatedAt: string | null;
  escalationNote: string | null;
  failureReason: string | null;
  createdAt: string;
  refundedAt: string | null;
  /** What the viewer may do next, so screens never guess. */
  can: { sellerDecide: boolean; escalate: boolean };
}

/** A refund with the order, store and buyer around it: what the admin queue shows. */
export interface AdminRefundView extends RefundView {
  storeName: string;
  buyerEmail: string;
}
