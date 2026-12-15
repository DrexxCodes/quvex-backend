import { orderTotals } from '../../lib/fees.js';
import { unitPriceKobo } from '../../lib/pricing.js';
import { MAX_LINE_QUANTITY } from './types.js';
import type { CartLineInput, CatalogProduct, LineIssue, LineSelection, Quote, QuoteGroup, QuoteLine } from './types.js';

/** Same choice, same line: product id plus the sorted value ids. */
export const lineKey = (productId: string, valueIds: readonly string[]): string => [productId, ...[...valueIds].sort()].join(':');

/** Sorts value ids, drops repeats, and merges lines with the same key by adding their quantities (capped). */
export function mergeLines(lines: readonly CartLineInput[]): CartLineInput[] {
  const merged = new Map<string, CartLineInput>();
  for (const l of lines) {
    const valueIds = [...new Set(l.valueIds)].sort();
    const key = lineKey(l.productId, valueIds);
    const prev = merged.get(key);
    if (prev) prev.quantity = Math.min(prev.quantity + l.quantity, MAX_LINE_QUANTITY);
    else merged.set(key, { productId: l.productId, quantity: Math.min(l.quantity, MAX_LINE_QUANTITY), valueIds });
  }
  return [...merged.values()];
}

const issue = (code: LineIssue['code'], message: string, available?: number): LineIssue => ({ code, message, ...(available !== undefined ? { available } : {}) });

/**
 * Prices one cart line against what the database says right now (PRD 5.4: unit_price = base + sum of the chosen adjustments)
 * and says what, if anything, stops it being bought. Pure: no database, no clock.
 * `buyerBusinessId` lets a seller see that their own product cannot be bought by themselves.
 */
export function priceLine(product: CatalogProduct | undefined, line: CartLineInput, buyerBusinessId: string | null = null): QuoteLine {
  const key = lineKey(line.productId, line.valueIds);
  if (!product || !product.visible || product.priceKobo === null || !['active', 'sold_out'].includes(product.status)) {
    return {
      key, productId: line.productId, title: product?.title ?? 'Unavailable product', coverUrl: product?.coverUrl ?? null, sku: null, quantity: line.quantity,
      basePriceKobo: 0, unitPriceKobo: 0, lineTotalKobo: 0, selections: [],
      seller: product ? { businessId: product.seller.businessId, username: product.seller.username, storeName: product.seller.storeName, logoUrl: product.seller.logoUrl } : { businessId: '', username: '', storeName: 'Unknown store', logoUrl: null },
      maxQuantity: 0, issues: [issue('unavailable', 'This product is no longer available')],
    };
  }

  const issues: LineIssue[] = [];
  const selections: LineSelection[] = [];
  const chosenByGroup = new Map<string, number>();

  for (const valueId of line.valueIds) {
    const group = product.groups.find((g) => g.values.some((v) => v.id === valueId));
    const value = group?.values.find((v) => v.id === valueId);
    if (!group || !value) {
      issues.push(issue('invalid_option', 'One of the chosen options is no longer offered'));
      continue;
    }
    chosenByGroup.set(group.id, (chosenByGroup.get(group.id) ?? 0) + 1);
    selections.push({ groupId: group.id, group: group.name, valueId: value.id, label: value.label, adjustmentKobo: value.priceAdjustmentKobo });
  }
  for (const g of product.groups) {
    const n = chosenByGroup.get(g.id) ?? 0;
    if (n > 1) issues.push(issue('invalid_option', `Choose only one ${g.name}`));
    if (n === 0 && g.required) issues.push(issue('missing_option', `Choose a ${g.name}`));
  }

  // stock: the product (when tracked) and every chosen value that counts units, minus what others are paying for right now
  const caps: number[] = [];
  if (product.trackQuantity) caps.push((product.stockQuantity ?? 0) - product.held);
  for (const s of selections) {
    const value = product.groups.flatMap((g) => g.values).find((v) => v.id === s.valueId);
    if (value && value.quantity !== null) caps.push(value.quantity - value.held);
  }
  const max: number | null = caps.length ? Math.max(Math.min(...caps), 0) : null;
  if (product.status === 'sold_out' || max === 0) issues.push(issue('sold_out', 'Sold out'));
  else if (max !== null && line.quantity > max) issues.push(issue('insufficient_stock', max === 1 ? 'Only 1 left' : `Only ${max} left`, max));

  if (buyerBusinessId && buyerBusinessId === product.seller.businessId) issues.push(issue('own_product', 'You cannot buy your own product'));

  const base = product.priceKobo;
  const unit = unitPriceKobo(base, selections.map((s) => s.adjustmentKobo));
  return {
    key, productId: product.id, title: product.title, coverUrl: product.coverUrl, sku: product.sku, quantity: line.quantity,
    basePriceKobo: base, unitPriceKobo: unit, lineTotalKobo: unit * line.quantity, selections,
    seller: { businessId: product.seller.businessId, username: product.seller.username, storeName: product.seller.storeName, logoUrl: product.seller.logoUrl },
    maxQuantity: max, issues,
  };
}

/** Groups priced lines by seller (one order each) and totals them, fees included. Lines with issues still show but make the quote not payable. */
export function buildQuote(
  lines: readonly QuoteLine[],
  feeModeOf: (businessId: string) => 'absorb' | 'pass',
  fees: { feePercentBps: number; feeFlatKobo: number },
  delivery: { shippingFeeKobo: number; pickupAddressOf: (businessId: string) => string | null } = { shippingFeeKobo: 0, pickupAddressOf: () => null },
): Quote {
  const bySeller = new Map<string, QuoteLine[]>();
  for (const l of lines) bySeller.set(l.seller.businessId, [...(bySeller.get(l.seller.businessId) ?? []), l]);

  const groups: QuoteGroup[] = [...bySeller.values()].map((group) => {
    const subtotal = group.reduce((sum, l) => sum + l.lineTotalKobo, 0);
    const mode = feeModeOf(group[0]!.seller.businessId);
    // a store with nothing priced (all lines unavailable) has no fee to show
    const t = subtotal > 0 ? orderTotals(subtotal, mode, fees.feePercentBps, fees.feeFlatKobo) : { serviceFeeKobo: 0, totalKobo: 0 };
    return { seller: group[0]!.seller, feeMode: mode, pickupAddress: delivery.pickupAddressOf(group[0]!.seller.businessId), lines: group, subtotalKobo: subtotal, serviceFeeKobo: t.serviceFeeKobo, totalKobo: t.totalKobo };
  });

  return {
    groups,
    itemCount: lines.reduce((n, l) => n + l.quantity, 0),
    subtotalKobo: groups.reduce((n, g) => n + g.subtotalKobo, 0),
    serviceFeeKobo: groups.reduce((n, g) => n + g.serviceFeeKobo, 0),
    totalKobo: groups.reduce((n, g) => n + g.totalKobo, 0),
    shippingFeeKobo: delivery.shippingFeeKobo,
    payable: lines.length > 0 && lines.every((l) => l.issues.length === 0),
  };
}
