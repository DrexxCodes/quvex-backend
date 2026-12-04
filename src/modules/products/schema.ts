import { z } from 'zod';
import { PRODUCT_CONDITIONS, LIMITS, MEDIA_KINDS, PRODUCT_STATUSES, STATUS_ACTIONS } from './types.js';

const emptyToNull = (v: string | null | undefined) => (v ? v : null);
const nullableText = (max: number) => z.string().trim().max(max).nullish().transform(emptyToNull);
const kobo = z.number().int().min(0).max(LIMITS.maxKobo);
const nullableKobo = kobo.nullish().transform((v) => v ?? null);
const quantity = z.number().int().min(0).max(1_000_000).nullish().transform((v) => v ?? null);

const dedupe = (list: string[]) => [...new Set(list)];
const tags = z
  .array(z.string().trim().toLowerCase().min(1).max(30))
  .max(LIMITS.tags)
  .default([])
  .transform(dedupe);

const mediaItem = z.object({ kind: z.enum(MEDIA_KINDS).default('image'), url: z.url().max(1000) });

const variationValue = z.object({
  id: z.uuid().optional(),
  label: z.string().trim().min(1).max(60),
  priceAdjustmentKobo: kobo.default(0),
  quantity,
  skuSuffix: nullableText(32),
  imageUrl: nullableText(1000),
});

const variationGroup = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(1).max(40),
  required: z.boolean().default(false),
  values: z.array(variationValue).min(1, 'Add at least one value to each variation').max(LIMITS.valuesPerGroup),
});

/**
 * A whole-product save. Every field has a default, so `{}` creates an empty draft. Media and variations are replaced
 * by exactly the lists sent, which is what the form holds. Drafts may be incomplete; the service enforces the
 * publish rules (readiness.ts) whenever the product is, or is becoming, live.
 */
export const productBody = z
  .object({
    title: z.string().trim().max(140).default(''),
    description: nullableText(20000),
    categoryId: z.uuid().nullish().transform((v) => v ?? null),
    subCategoryId: z.uuid().nullish().transform((v) => v ?? null),
    priceKobo: nullableKobo,
    compareAtPriceKobo: nullableKobo,
    condition: z.enum(PRODUCT_CONDITIONS).default('new'),
    tags,
    sku: nullableText(64),
    trackQuantity: z.boolean().default(false),
    stockQuantity: quantity,
    lowStockThreshold: quantity,
    fulfilmentNote: nullableText(500),
    media: z.array(mediaItem).max(LIMITS.images + 1).default([]),
    variationGroups: z.array(variationGroup).max(LIMITS.groups).default([]),
  })
  .superRefine((p, ctx) => {
    if (p.subCategoryId && !p.categoryId) ctx.addIssue({ code: 'custom', path: ['subCategoryId'], message: 'Pick a category first' });
    if (p.compareAtPriceKobo !== null && p.priceKobo !== null && p.compareAtPriceKobo <= p.priceKobo) {
      ctx.addIssue({ code: 'custom', path: ['compareAtPriceKobo'], message: 'The compare-at price must be higher than the price' });
    }

    const images = p.media.filter((m) => m.kind === 'image').length;
    if (images > LIMITS.images) ctx.addIssue({ code: 'custom', path: ['media'], message: `Use at most ${LIMITS.images} photos` });
    if (p.media.filter((m) => m.kind === 'video').length > 1) ctx.addIssue({ code: 'custom', path: ['media'], message: 'Only one video is allowed' });
    if (new Set(p.media.map((m) => m.url)).size !== p.media.length) ctx.addIssue({ code: 'custom', path: ['media'], message: 'The same file is attached twice' });

    const names = new Set<string>();
    p.variationGroups.forEach((g, gi) => {
      const key = g.name.toLowerCase();
      if (names.has(key)) ctx.addIssue({ code: 'custom', path: ['variationGroups', gi, 'name'], message: `"${g.name}" is used twice` });
      names.add(key);
      const labels = new Set<string>();
      g.values.forEach((v, vi) => {
        const l = v.label.toLowerCase();
        if (labels.has(l)) ctx.addIssue({ code: 'custom', path: ['variationGroups', gi, 'values', vi, 'label'], message: `"${v.label}" is used twice in ${g.name}` });
        labels.add(l);
      });
    });
  });

export const idParams = z.object({ id: z.uuid() });

const flag = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

export const listQuery = z.object({
  status: z.enum(PRODUCT_STATUSES).optional(),
  q: z.string().trim().max(80).optional(),
  lowStock: flag.optional(),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const statusBody = z.object({ action: z.enum(STATUS_ACTIONS) });

// ---- responses -------------------------------------------------------------------------------------------

const mediaOut = z.object({ id: z.uuid(), kind: z.enum(MEDIA_KINDS), url: z.string(), sortOrder: z.number().int() });
const valueOut = z.object({
  id: z.uuid(),
  label: z.string(),
  priceAdjustmentKobo: z.number().int(),
  quantity: z.number().int().nullable(),
  skuSuffix: z.string().nullable(),
  imageUrl: z.string().nullable(),
  sortOrder: z.number().int(),
});
const groupOut = z.object({ id: z.uuid(), name: z.string(), required: z.boolean(), sortOrder: z.number().int(), values: z.array(valueOut) });
const ref = z.object({ id: z.uuid(), name: z.string(), slug: z.string() });
const issueOut = z.object({ field: z.enum(['title', 'description', 'category', 'price', 'compareAt', 'media', 'stock', 'variations']), message: z.string() });

export const sellerProductSchema = z.object({
  id: z.uuid(),
  status: z.enum(PRODUCT_STATUSES),
  title: z.string(),
  description: z.string().nullable(),
  priceKobo: z.number().int().nullable(),
  compareAtPriceKobo: z.number().int().nullable(),
  priceRange: z.object({ minKobo: z.number().int(), maxKobo: z.number().int() }).nullable(),
  categoryId: z.uuid().nullable(),
  subCategoryId: z.uuid().nullable(),
  category: ref.nullable(),
  subCategory: ref.nullable(),
  condition: z.enum(PRODUCT_CONDITIONS),
  tags: z.array(z.string()),
  sku: z.string().nullable(),
  trackQuantity: z.boolean(),
  stockQuantity: z.number().int().nullable(),
  lowStockThreshold: z.number().int().nullable(),
  lowStock: z.boolean(),
  fulfilmentNote: z.string().nullable(),
  rejectionReason: z.string().nullable(),
  uploadPaid: z.boolean(),
  coverUrl: z.string().nullable(),
  media: z.array(mediaOut),
  variationGroups: z.array(groupOut),
  publishIssues: z.array(issueOut),
  createdAt: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable(),
});

export const productResponse = z.object({ product: sellerProductSchema });

const listItem = z.object({
  id: z.uuid(),
  status: z.enum(PRODUCT_STATUSES),
  title: z.string(),
  priceKobo: z.number().int().nullable(),
  priceMaxKobo: z.number().int().nullable(),
  coverUrl: z.string().nullable(),
  categoryName: z.string().nullable(),
  trackQuantity: z.boolean(),
  stockQuantity: z.number().int().nullable(),
  lowStockThreshold: z.number().int().nullable(),
  lowStock: z.boolean(),
  variationCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const counts = z.object({
  all: z.number().int(),
  draft: z.number().int(),
  pending_review: z.number().int(),
  active: z.number().int(),
  rejected: z.number().int(),
  paused: z.number().int(),
  sold_out: z.number().int(),
  archived: z.number().int(),
  lowStock: z.number().int(),
});

export const listResponse = z.object({ items: z.array(listItem), nextCursor: z.string().nullable(), counts });
export const okResponse = z.object({ ok: z.literal(true) });

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});
