import type { FeeMode } from '../../lib/fees.js';

export const MAX_CART_LINES = 50;
export const MAX_LINE_QUANTITY = 99;

/** What a client sends for one cart line. Prices are never sent: the server always reprices. */
export interface CartLineInput {
  productId: string;
  quantity: number;
  /** The chosen variation values, at most one per group. */
  valueIds: string[];
}

// ---- catalogue facts a line is priced against (loaded from the database, see catalog.repository.ts) ----------------

export interface CatalogValue {
  id: string;
  label: string;
  priceAdjustmentKobo: number;
  /** Units of this value. Null = not counted. */
  quantity: number | null;
  /** Units held by buyers who are in the middle of paying. */
  held: number;
}

export interface CatalogGroup {
  id: string;
  name: string;
  required: boolean;
  values: CatalogValue[];
}

export interface CatalogSeller {
  businessId: string;
  ownerId: string;
  username: string;
  storeName: string;
  logoUrl: string | null;
  feeMode: FeeMode;
  /** Where a buyer collects. Null = the seller has not set one, so pickup is not offered for this store. */
  pickupAddress: string | null;
}

export interface CatalogProduct {
  id: string;
  title: string;
  status: string;
  priceKobo: number | null;
  coverUrl: string | null;
  sku: string | null;
  trackQuantity: boolean;
  stockQuantity: number | null;
  /** Units held at product level by buyers who are in the middle of paying. */
  held: number;
  /** False when the store is banned or the category is switched off: the product is hidden from shoppers. */
  visible: boolean;
  seller: CatalogSeller;
  groups: CatalogGroup[];
}

// ---- the priced result --------------------------------------------------------------------------------------------

export type IssueCode = 'unavailable' | 'sold_out' | 'insufficient_stock' | 'missing_option' | 'invalid_option' | 'own_product';

export interface LineIssue {
  code: IssueCode;
  message: string;
  /** For insufficient_stock: how many can still be bought. */
  available?: number;
}

export interface LineSelection {
  groupId: string;
  group: string;
  valueId: string;
  label: string;
  adjustmentKobo: number;
}

export interface QuoteLine {
  /** product id plus sorted value ids: the same choice is always the same line. */
  key: string;
  productId: string;
  title: string;
  coverUrl: string | null;
  sku: string | null;
  quantity: number;
  basePriceKobo: number;
  unitPriceKobo: number;
  lineTotalKobo: number;
  selections: LineSelection[];
  seller: Pick<CatalogSeller, 'businessId' | 'username' | 'storeName' | 'logoUrl'>;
  /** The most the buyer can add right now (null = no limit). */
  maxQuantity: number | null;
  issues: LineIssue[];
}

export interface QuoteGroup {
  seller: QuoteLine['seller'];
  feeMode: FeeMode;
  /** Pickup address of this store, or null when pickup is not offered. */
  pickupAddress: string | null;
  lines: QuoteLine[];
  subtotalKobo: number;
  serviceFeeKobo: number;
  totalKobo: number;
}

export interface Quote {
  groups: QuoteGroup[];
  itemCount: number;
  subtotalKobo: number;
  serviceFeeKobo: number;
  /** Goods plus service fee. The shipping fee is not in here: it is added at checkout only when the buyer picks delivery. */
  totalKobo: number;
  /** The flat fee one seller order costs when delivered (set by an admin). */
  shippingFeeKobo: number;
  /** True when every line can be bought as it is. Checkout refuses anything else. */
  payable: boolean;
}
