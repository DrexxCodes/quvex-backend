import type { EscrowHeld } from '../escrow/types.js';

export interface Range {
  from: string;
  to: string;
}

export interface Totals {
  /** What buyers paid for the seller's orders in the period (ledger `sale`). */
  grossKobo: number;
  /** The Quvex fee kept, after any fee returned on refunds. */
  feesKobo: number;
  refundsKobo: number;
  /** gross - fees - refunds: the same net the wallet calendar shows. */
  netKobo: number;
  orders: number;
  itemsSold: number;
  averageOrderKobo: number;
}

export interface SeriesPoint {
  day: string;
  grossKobo: number;
  netKobo: number;
  orders: number;
}

export interface CategoryShare {
  name: string;
  revenueKobo: number;
  /** 0 to 1 of the period's item sales. */
  share: number;
}

export interface TopProduct {
  productId: string | null;
  title: string;
  coverUrl: string | null;
  units: number;
  revenueKobo: number;
}

export interface Overview {
  range: Range & { days: number };
  previousRange: Range;
  totals: Totals;
  previous: Totals;
  series: SeriesPoint[];
  orderStatus: Array<{ status: string; count: number }>;
  categories: CategoryShare[];
  topProducts: TopProduct[];
  /** Lodge money paid but not yet released. Right now, not for the range: it is not part of the totals above until it is released. */
  escrow: EscrowHeld;
}
