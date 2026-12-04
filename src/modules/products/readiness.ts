import type { PublishIssue } from './types.js';

export const UNTITLED = 'Untitled draft';

/** The fields the readiness check looks at. Both a stored product and a form payload fit this shape. */
export interface Readiness {
  title: string;
  description: string | null;
  categoryId: string | null;
  priceKobo: number | null;
  compareAtPriceKobo: number | null;
  trackQuantity: boolean;
  stockQuantity: number | null;
  imageCount: number;
}

/**
 * What is missing before a product can go live. Empty array = ready. Drafts are allowed to be incomplete,
 * everything else is not. The frontend runs the same rules (features/product/readiness.ts) to show the checklist.
 */
export function publishIssues(p: Readiness): PublishIssue[] {
  const issues: PublishIssue[] = [];
  const title = p.title.trim();
  if (title.length < 3 || title === UNTITLED) issues.push({ field: 'title', message: 'Give the product a name (at least 3 characters)' });
  if ((p.description ?? '').trim().length < 10) issues.push({ field: 'description', message: 'Add a description (at least 10 characters)' });
  if (!p.categoryId) issues.push({ field: 'category', message: 'Pick a category' });
  if (p.priceKobo === null || p.priceKobo <= 0) issues.push({ field: 'price', message: 'Set a price above zero' });
  if (p.compareAtPriceKobo !== null && p.priceKobo !== null && p.compareAtPriceKobo <= p.priceKobo) {
    issues.push({ field: 'compareAt', message: 'The compare-at price must be higher than the price' });
  }
  if (p.imageCount < 1) issues.push({ field: 'media', message: 'Add at least one photo' });
  if (p.trackQuantity && p.stockQuantity === null) issues.push({ field: 'stock', message: 'Enter how many you have in stock' });
  return issues;
}
