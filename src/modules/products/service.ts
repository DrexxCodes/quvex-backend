import { config } from '../../config/index.js';
import { formatKobo } from '../../lib/money.js';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { removeProductMedia } from '../../providers/supabase/storage.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { isOwnMediaUrl, objectPathFromUrl } from './media-guard.js';
import { publishIssues, UNTITLED } from './readiness.js';
import { settingsService } from '../settings/service.js';
import { needsUploadPayment, publishTarget } from './publish-rules.js';
import { productsRepository as repo } from './repository.js';
import type { WriteResult } from './repository.js';
import { LIVE_STATUSES } from './types.js';
import type { ProductInput, ProductListQuery, ProductStatus, SellerContext, SellerProduct, SellerProductPage, StatusAction } from './types.js';

interface Logger {
  warn: (obj: unknown, msg?: string) => void;
}

const issueSummary = (issues: Array<{ message: string }>) => issues.map((i) => i.message).join('. ');

/** Draft titles are stored even when short or empty (the table needs 3 or more characters), publishing demands a real one. */
const storedTitle = (title: string) => (title.trim().length >= 3 ? title.trim() : UNTITLED);

/** Every photo and video must be a file the seller uploaded into their own folder of the product-media bucket. */
function assertOwnMedia(ctx: SellerContext, input: ProductInput) {
  const urls = [...input.media.map((m) => m.url), ...input.variationGroups.flatMap((g) => g.values.map((v) => v.imageUrl).filter((u): u is string => Boolean(u)))];
  const bad = urls.filter((u) => !isOwnMediaUrl(u, config.SUPABASE_URL, ctx.userId));
  if (bad.length) throw badRequest('Photos and videos must be uploaded through Quvex', { urls: bad });
}

function readinessOf(input: ProductInput) {
  return publishIssues({
    title: input.title,
    description: input.description,
    categoryId: input.categoryId,
    priceKobo: input.priceKobo,
    compareAtPriceKobo: input.compareAtPriceKobo,
    trackQuantity: input.trackQuantity,
    stockQuantity: input.stockQuantity,
    imageCount: input.media.filter((m) => m.kind === 'image').length,
  });
}

/** Copy of a stored product as form input (ids dropped, so the copy gets rows of its own). */
export function inputFromProduct(p: SellerProduct): ProductInput {
  return {
    title: p.title,
    description: p.description,
    categoryId: p.categoryId,
    subCategoryId: p.subCategoryId,
    priceKobo: p.priceKobo,
    compareAtPriceKobo: p.compareAtPriceKobo,
    condition: p.condition,
    tags: p.tags,
    sku: p.sku,
    trackQuantity: p.trackQuantity,
    stockQuantity: p.stockQuantity,
    lowStockThreshold: p.lowStockThreshold,
    fulfilmentNote: p.fulfilmentNote,
    media: p.media.map((m) => ({ kind: m.kind, url: m.url })),
    variationGroups: p.variationGroups.map((g) => ({
      name: g.name,
      required: g.required,
      values: g.values.map((v) => ({ label: v.label, priceAdjustmentKobo: v.priceAdjustmentKobo, quantity: v.quantity, skuSuffix: v.skuSuffix, imageUrl: v.imageUrl })),
    })),
  };
}

/** Stored files nothing points at any more are removed, after the response. A failure only leaves a stray file behind. */
function cleanup(urls: string[], log?: Logger) {
  if (!urls.length) return;
  void (async () => {
    try {
      const dead = await repo.unreferencedUrls(urls);
      const paths = dead.map((u) => objectPathFromUrl(u, config.SUPABASE_URL)).filter((p): p is string => p !== null);
      await removeProductMedia(paths);
    } catch (err) {
      log?.warn({ err }, 'could not remove unused product media');
    }
  })();
}

function unwrap(result: WriteResult, log?: Logger): SellerProduct {
  if (!result.ok) {
    if (result.reason === 'not_found') throw notFound('Product not found');
    throw badRequest(result.message ?? 'That category is not available');
  }
  cleanup(result.orphans, log);
  return result.product;
}

async function assertCategory(input: ProductInput) {
  if (input.categoryId && !(await repo.categoryUsable(input.categoryId, input.subCategoryId))) throw badRequest('That category or sub category is not available');
}

/** What each action may start from, and where it leads. `publish` picks active or sold_out by stock. */
const TRANSITIONS: Record<StatusAction, { from: ProductStatus[]; to: ProductStatus }> = {
  publish: { from: ['draft', 'rejected', 'paused'], to: 'active' },
  pause: { from: ['active', 'sold_out'], to: 'paused' },
  mark_sold: { from: ['active'], to: 'sold_out' },
  archive: { from: ['draft', 'pending_review', 'active', 'rejected', 'paused', 'sold_out'], to: 'archived' },
  restore: { from: ['archived'], to: 'draft' },
};

export const productsService = {
  async list(ctx: SellerContext, query: ProductListQuery): Promise<SellerProductPage> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    const [{ rows, hasMore }, counts] = await Promise.all([repo.list(ctx.businessId, query, cursor), repo.counts(ctx.businessId)]);
    const last = rows.at(-1);
    return {
      items: rows.map(({ cursorValue: _c, ...item }) => item),
      nextCursor: hasMore && last ? encodeCursor({ v: last.cursorValue, id: last.id }) : null,
      counts,
    };
  },

  async get(ctx: SellerContext, id: string): Promise<SellerProduct> {
    const product = await repo.get(ctx.businessId, id);
    if (!product) throw notFound('Product not found');
    return product;
  },

  /** Always creates a draft. Publishing is a separate action so a half filled form can never go live by accident. */
  async create(ctx: SellerContext, input: ProductInput, log?: Logger): Promise<SellerProduct> {
    assertOwnMedia(ctx, input);
    await assertCategory(input);
    return unwrap(await repo.create(ctx, input, storedTitle(input.title)), log);
  },

  async update(ctx: SellerContext, id: string, input: ProductInput, log?: Logger): Promise<SellerProduct> {
    assertOwnMedia(ctx, input);
    const result = await repo.update(ctx, id, input, storedTitle(input.title), async (current) => {
      if (current.status === 'archived') throw conflict('This product is archived. Restore it before editing.');
      if (LIVE_STATUSES.includes(current.status)) {
        const issues = readinessOf(input);
        if (issues.length) throw unprocessable('PUBLISH_INCOMPLETE', `This product is live, so it still needs: ${issueSummary(issues)}`, issues);
      }
      if (input.categoryId !== current.categoryId || input.subCategoryId !== current.subCategoryId) await assertCategory(input);
    });
    return unwrap(result, log);
  },

  async changeStatus(ctx: SellerContext, id: string, action: StatusAction): Promise<SellerProduct> {
    const product = await this.get(ctx, id);
    const rule = TRANSITIONS[action];
    if (!rule.from.includes(product.status)) throw conflict(`You cannot ${action.replace('_', ' ')} a product that is ${product.status.replace('_', ' ')}`);

    let to: ProductStatus = rule.to;
    if (action === 'publish') {
      await this.assertPublishable(ctx, product);
      // Read fresh on every publish: an admin toggle applies to the very next click.
      const settings = await settingsService.getAll();
      if (needsUploadPayment(settings.uploadPaymentEnabled, product)) {
        throw new AppError(402, 'PAYMENT_REQUIRED', `Publishing costs ${formatKobo(settings.uploadPaymentAmountKobo)}. Pay it to continue.`, { amountKobo: settings.uploadPaymentAmountKobo });
      }
      to = publishTarget(product, settings.approvalRequiredProducts);
    }

    if (!(await repo.setStatus(ctx.businessId, id, product.status, to))) throw conflict('This product changed while you were working. Reload and try again.');
    return this.get(ctx, id);
  },

  /** Store status and completeness checks every publish (and every upload payment) must pass. */
  async assertPublishable(ctx: SellerContext, product: SellerProduct): Promise<void> {
    const gate = await repo.getBusinessGate(ctx.businessId);
    if (!gate || gate.status === 'banned') throw forbidden('This business has been banned');
    if (gate.status === 'pending') throw new AppError(403, 'PUBLISH_BLOCKED', 'Your store is awaiting approval. You can save drafts now and publish once an admin approves you.');
    if (gate.blockPublishing) throw new AppError(403, 'PUBLISH_BLOCKED', 'Publishing is turned off for your store while it is suspended.');
    if (product.publishIssues.length) throw unprocessable('PUBLISH_INCOMPLETE', `Finish these first: ${issueSummary(product.publishIssues)}`, product.publishIssues);
  },

  async remove(ctx: SellerContext, id: string, log?: Logger): Promise<void> {
    const product = await this.get(ctx, id);
    if (product.status !== 'draft' && product.status !== 'rejected') throw conflict('Only drafts can be deleted. Archive this product instead.');
    const urls = await repo.remove(ctx.businessId, id, ['draft', 'rejected']);
    if (urls === null) throw conflict('This product changed while you were working. Reload and try again.');
    cleanup(urls, log);
  },

  /** A copy as a new draft: same details, photos and variations, new ids. Photos are shared, so deletes check references first. */
  async duplicate(ctx: SellerContext, id: string, log?: Logger): Promise<SellerProduct> {
    const source = await this.get(ctx, id);
    const base = source.title === UNTITLED ? UNTITLED : `${source.title.slice(0, 133)} (copy)`;
    return unwrap(await repo.create(ctx, inputFromProduct(source), base), log);
  },
};
