import type { ProductStatus } from './types.js';

/** Statuses a publish can start from where the admin rules (approval, upload fee) apply. Resuming a paused product is not a new publish. */
const NEW_PUBLISH_FROM: readonly ProductStatus[] = ['draft', 'rejected'];

/**
 * Does publishing this product need the upload fee paid first? Only when the admin switched it on, the listing has not
 * paid already, and this is a new publish (draft or rejected). One fee covers the listing for its lifetime.
 * The frontend mirrors this in features/product/publish-flow.ts.
 */
export function needsUploadPayment(uploadPaymentEnabled: boolean, p: { status: ProductStatus; uploadPaid: boolean }): boolean {
  return uploadPaymentEnabled && !p.uploadPaid && NEW_PUBLISH_FROM.includes(p.status);
}

/** Where a publish lands: the review queue when approvals are on, otherwise live (sold out when tracked stock is zero). */
export function publishTarget(
  p: { status: ProductStatus; trackQuantity: boolean; stockQuantity: number | null },
  approvalRequired: boolean,
): ProductStatus {
  if (approvalRequired && NEW_PUBLISH_FROM.includes(p.status)) return 'pending_review';
  return p.trackQuantity && p.stockQuantity === 0 ? 'sold_out' : 'active';
}

/** What an admin approval makes of a product waiting in review. */
export const approvedStatus = (p: { trackQuantity: boolean; stockQuantity: number | null }): ProductStatus =>
  p.trackQuantity && p.stockQuantity === 0 ? 'sold_out' : 'active';
