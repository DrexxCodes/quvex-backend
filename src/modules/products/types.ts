import type { ProductCondition } from '../catalog/types.js';

export { PRODUCT_CONDITIONS } from '../catalog/types.js';
export type { ProductCondition } from '../catalog/types.js';

export const PRODUCT_STATUSES = ['draft', 'pending_review', 'active', 'rejected', 'paused', 'sold_out', 'archived'] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

/** Statuses where the product is (or is about to be) in front of buyers. Edits to these must stay publishable. */
export const LIVE_STATUSES: readonly ProductStatus[] = ['pending_review', 'active', 'paused', 'sold_out'];

export const MEDIA_KINDS = ['image', 'video'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const STATUS_ACTIONS = ['publish', 'pause', 'mark_sold', 'archive', 'restore'] as const;
export type StatusAction = (typeof STATUS_ACTIONS)[number];

/** Limits shared by the schema, the service and the docs. */
export const LIMITS = {
  images: 8,
  groups: 10,
  valuesPerGroup: 30,
  tags: 20,
  /** Prices above this (NGN 1 billion, in kobo) are refused. Also matches the SQL check on variation adjustments. */
  maxKobo: 100_000_000_000,
} as const;

export interface MediaItem {
  id: string;
  kind: MediaKind;
  url: string;
  sortOrder: number;
}

export interface VariationValue {
  id: string;
  label: string;
  /** Integer kobo added to the base price when this value is chosen. */
  priceAdjustmentKobo: number;
  /** Units of this variation in stock. Null = not counted separately. */
  quantity: number | null;
  skuSuffix: string | null;
  imageUrl: string | null;
  sortOrder: number;
}

export interface VariationGroup {
  id: string;
  name: string;
  required: boolean;
  sortOrder: number;
  values: VariationValue[];
}

export interface PublishIssue {
  field: 'title' | 'description' | 'category' | 'price' | 'compareAt' | 'media' | 'stock' | 'variations';
  message: string;
}

export interface SellerProduct {
  id: string;
  status: ProductStatus;
  title: string;
  description: string | null;
  priceKobo: number | null;
  compareAtPriceKobo: number | null;
  /** Lowest and highest price once variation adjustments are applied. Equal to the base price without variations. */
  priceRange: { minKobo: number; maxKobo: number } | null;
  categoryId: string | null;
  subCategoryId: string | null;
  category: { id: string; name: string; slug: string } | null;
  subCategory: { id: string; name: string; slug: string } | null;
  condition: ProductCondition;
  tags: string[];
  sku: string | null;
  trackQuantity: boolean;
  stockQuantity: number | null;
  lowStockThreshold: number | null;
  lowStock: boolean;
  fulfilmentNote: string | null;
  rejectionReason: string | null;
  /** True once a publishing fee has been paid for this listing (see 018_product_review.sql). */
  uploadPaid: boolean;
  coverUrl: string | null;
  media: MediaItem[];
  variationGroups: VariationGroup[];
  /** What is still missing before this can be published. Empty means it is ready. */
  publishIssues: PublishIssue[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface SellerProductListItem {
  id: string;
  status: ProductStatus;
  title: string;
  priceKobo: number | null;
  priceMaxKobo: number | null;
  coverUrl: string | null;
  categoryName: string | null;
  trackQuantity: boolean;
  stockQuantity: number | null;
  lowStockThreshold: number | null;
  lowStock: boolean;
  variationCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProductCounts {
  all: number;
  draft: number;
  pending_review: number;
  active: number;
  rejected: number;
  paused: number;
  sold_out: number;
  archived: number;
  lowStock: number;
}

export interface SellerProductPage {
  items: SellerProductListItem[];
  nextCursor: string | null;
  counts: ProductCounts;
}

/** What the form sends. A whole-product save: media and variations are replaced by exactly this list. */
export interface ProductInput {
  title: string;
  description: string | null;
  categoryId: string | null;
  subCategoryId: string | null;
  priceKobo: number | null;
  compareAtPriceKobo: number | null;
  condition: ProductCondition;
  tags: string[];
  sku: string | null;
  trackQuantity: boolean;
  stockQuantity: number | null;
  lowStockThreshold: number | null;
  fulfilmentNote: string | null;
  media: Array<{ kind: MediaKind; url: string }>;
  variationGroups: Array<{
    id?: string | undefined;
    name: string;
    required: boolean;
    values: Array<{
      id?: string | undefined;
      label: string;
      priceAdjustmentKobo: number;
      quantity: number | null;
      skuSuffix: string | null;
      imageUrl: string | null;
    }>;
  }>;
}

export interface ProductListQuery {
  status?: ProductStatus | undefined;
  q?: string | undefined;
  lowStock?: boolean | undefined;
  cursor?: string | undefined;
  limit: number;
}

/** The seller making the call, from the auth plugin. */
export interface SellerContext {
  userId: string;
  businessId: string;
}
