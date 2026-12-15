/**
 * Seller ratings. A seller row keeps three numbers: the sum of all stars, how many reviews, and the average shown to shoppers.
 * A new review changes them in one step, no rescan of the reviews:   average = round1((sum + stars) / (count + 1)).
 * The SQL function submit_seller_review does exactly this inside the database (so concurrent reviews cannot clash);
 * `nextRating` is the same rule in code, used by the tests that check the two agree.
 */
export interface RatingTotals {
  sum: number;
  count: number;
}

export const STAR_MIN = 1;
export const STAR_MAX = 5;

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Average to one decimal place, or null when nobody has rated yet. */
export const averageOf = (t: RatingTotals): number | null => (t.count > 0 ? round1(t.sum / t.count) : null);

/** The totals after one more review. */
export function nextRating(t: RatingTotals, stars: number): RatingTotals & { average: number } {
  if (!Number.isInteger(stars) || stars < STAR_MIN || stars > STAR_MAX) throw new RangeError('stars must be a whole number from 1 to 5');
  const sum = t.sum + stars;
  const count = t.count + 1;
  return { sum, count, average: round1(sum / count) };
}

/** What the API shows: `null` until the first review ("No ratings yet"). */
export const ratingView = (avg: number | string | null, count: number): { average: number; count: number } | null =>
  avg === null || count <= 0 ? null : { average: Number(avg), count };

/** "Ada Okafor" becomes "Ada O.": enough to feel real, little enough to protect the buyer. */
export function reviewerName(full: string | null | undefined): string {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Buyer';
  const first = parts[0]!.slice(0, 30);
  const last = parts.length > 1 ? parts[parts.length - 1]![0] : null;
  return last ? `${first} ${last.toUpperCase()}.` : first;
}
