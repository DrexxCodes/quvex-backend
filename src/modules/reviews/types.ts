export interface ReviewItem {
  /** What was bought: a product, or a lodge. */
  kind: 'product' | 'lodge';
  /** A product that was bought. Null when the product was removed or is no longer listed (the name still shows, without a link). */
  productId: string | null;
  /** A lodge that was booked, as the address of its page. Null for products, and for a lodge that is no longer listed. */
  lodgeSlug: string | null;
  title: string;
}

export interface ReviewView {
  id: string;
  rating: number;
  body: string | null;
  reviewerName: string;
  createdAt: string;
  /** Set when the buyer changed their review after posting it. */
  editedAt: string | null;
  items: ReviewItem[];
}

export interface SellerRating {
  average: number;
  count: number;
}

/** The review attached to one order or lodge booking, as stored. */
export interface OwnReviewRow {
  id: string;
  rating: number;
  body: string | null;
  createdAt: Date;
  editedAt: Date | null;
  removedAt: Date | null;
  removedReason: string | null;
}

/** What an order or booking page shows about its own review. */
export interface OwnReviewView {
  rating: number;
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  /** When the buyer can no longer edit it. Null when they cannot edit it now (window over, editing off, removed, or not the buyer). */
  editableUntil: string | null;
  /** An admin took it down. Never shown to the seller. */
  removed: boolean;
  removalReason: string | null;
}

export type SubmitResult =
  | { result: 'ok'; id: string; average: number; count: number }
  | { result: 'not_found' }
  | { result: 'not_reviewable' }
  | { result: 'already_reviewed' };

export type EditResult =
  | { result: 'ok'; average: number | null; count: number }
  | { result: 'not_found' }
  | { result: 'removed' }
  | { result: 'window_closed' };

export type RemoveResult =
  | { result: 'ok'; average: number | null; count: number }
  | { result: 'not_found' }
  | { result: 'already_removed' };

/** A review as an admin sees it: who wrote it, from which order or booking, and whether it has been removed. */
export interface AdminReviewView {
  id: string;
  kind: 'order' | 'lodge';
  /** The order number or the lodge booking number. */
  reference: string;
  rating: number;
  body: string | null;
  reviewerName: string;
  reviewerEmail: string | null;
  createdAt: string;
  editedAt: string | null;
  titles: string[];
  removed: { at: string; reason: string } | null;
}
