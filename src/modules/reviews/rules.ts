import type { OwnReviewRow, OwnReviewView } from './types.js';

type Perspective = 'buyer' | 'seller' | 'admin';
const HOUR = 3_600_000;

/** Can the buyer still change this review? Needs editing switched on (window above 0), the review alive, and the window not over. */
export function canEditReview(row: Pick<OwnReviewRow, 'createdAt' | 'removedAt'> | null, windowHours: number, now = Date.now()): boolean {
  return Boolean(row) && !row!.removedAt && windowHours > 0 && now <= row!.createdAt.getTime() + windowHours * HOUR;
}

/**
 * The review as one side of the order sees it. The buyer sees their own, with when they can still edit it, and the reason if an admin removed it.
 * The seller never sees a removed review. The admin sees everything.
 */
export function ownReviewView(row: OwnReviewRow | null, perspective: Perspective, windowHours: number, now = Date.now()): OwnReviewView | null {
  if (!row) return null;
  if (row.removedAt && perspective === 'seller') return null;
  const editable = perspective === 'buyer' && canEditReview(row, windowHours, now);
  return {
    rating: row.rating,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt ? row.editedAt.toISOString() : null,
    editableUntil: editable ? new Date(row.createdAt.getTime() + windowHours * HOUR).toISOString() : null,
    removed: Boolean(row.removedAt),
    removalReason: perspective === 'seller' ? null : row.removedReason,
  };
}
