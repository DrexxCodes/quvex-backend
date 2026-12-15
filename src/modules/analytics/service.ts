import { lagosDay } from '../../lib/lagos.js';
import { escrowRepository } from '../escrow/repository.js';
import { analyticsRepository as repo } from './repository.js';
import { previousRange, resolveRange, rollupCategories } from './shape.js';
import type { Overview } from './types.js';

export const analyticsService = {
  /** Everything the seller dashboard charts need for one range, in parallel. `today` is injectable for tests. */
  async overview(businessId: string, input: { from?: string | undefined; to?: string | undefined }, today = lagosDay()): Promise<Overview> {
    const range = resolveRange(input, today);
    const prev = previousRange(range);
    const [totals, previous, series, orderStatus, categories, topProducts, escrow] = await Promise.all([
      repo.totals(businessId, range.from, range.to),
      repo.totals(businessId, prev.from, prev.to),
      repo.series(businessId, range.from, range.to),
      repo.orderStatus(businessId, range.from, range.to),
      repo.categorySales(businessId, range.from, range.to),
      repo.topProducts(businessId, range.from, range.to, 5),
      escrowRepository.heldTotals({ businessId }),
    ]);
    return { range, previousRange: prev, totals, previous, series, orderStatus, categories: rollupCategories(categories), topProducts, escrow };
  },
};
