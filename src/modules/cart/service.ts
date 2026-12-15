import { settingsService } from '../settings/service.js';
import { buildQuote, mergeLines, priceLine } from './pricing.js';
import { cartRepository, loadCatalog } from './repository.js';
import type { CartLineInput, CatalogProduct, Quote, QuoteLine } from './types.js';
import type pg from 'pg';

/** Prices lines against the catalogue as it is right now. `q` lets checkout read inside its own transaction. */
export async function priceLines(lines: readonly CartLineInput[], buyerBusinessId: string | null, q?: Pick<pg.Pool, 'query'>): Promise<{ lines: QuoteLine[]; catalog: Map<string, CatalogProduct> }> {
  const merged = mergeLines(lines);
  const catalog = await loadCatalog([...new Set(merged.map((l) => l.productId))], q);
  return { lines: merged.map((l) => priceLine(catalog.get(l.productId), l, buyerBusinessId)), catalog };
}

export const cartService = {
  /** The cart as a shopper sees it: repriced, with a stock check and what stops each line, grouped per seller with fees. Works for guests. */
  async quote(lines: readonly CartLineInput[], buyerBusinessId: string | null = null): Promise<Quote> {
    const [{ lines: priced, catalog }, settings] = await Promise.all([priceLines(lines, buyerBusinessId), settingsService.getAll()]);
    const feeMode = (businessId: string) => [...catalog.values()].find((p) => p.seller.businessId === businessId)?.seller.feeMode ?? 'absorb';
    const pickupAddressOf = (businessId: string) => [...catalog.values()].find((p) => p.seller.businessId === businessId)?.seller.pickupAddress ?? null;
    return buildQuote(priced, feeMode, { feePercentBps: settings.feePercentBps, feeFlatKobo: settings.feeFlatKobo }, { shippingFeeKobo: settings.shippingFeeKobo, pickupAddressOf });
  },

  get: (userId: string) => cartRepository.get(userId),
  replace: (userId: string, items: readonly CartLineInput[]) => cartRepository.save(userId, items, false),
  /** Guest cart joins the saved one on login: same line adds up (capped at 99), anything else is kept. */
  merge: (userId: string, items: readonly CartLineInput[]) => cartRepository.save(userId, items, true),
};
