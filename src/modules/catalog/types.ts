export const PRODUCT_SORTS = ['new', 'price_asc', 'price_desc', 'popular'] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];

export const PRODUCT_CONDITIONS = ['new', 'used', 'refurbished'] as const;
export type ProductCondition = (typeof PRODUCT_CONDITIONS)[number];

export interface SubCategory {
  id: string;
  categoryId: string;
  name: string;
  slug: string;
  sortOrder: number;
  isActive: boolean;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  imageUrl: string | null;
  sortOrder: number;
  isActive: boolean;
  /** Stored single field, maintained by database triggers. */
  productCount: number;
  subCategories: SubCategory[];
}

export interface ProductCard {
  id: string;
  title: string;
  /** Integer kobo. */
  priceKobo: number;
  compareAtPriceKobo: number | null;
  coverUrl: string | null;
  condition: ProductCondition;
  inStock: boolean;
  /** A required option (size, colour...) must be chosen, so the card cannot add it straight to the cart. */
  needsOptions: boolean;
  seller: { username: string; storeName: string; logoUrl: string | null };
}

export interface ProductFilters {
  /** A seller's username: the storefront page lists one business's products. Not exposed on the public browse query. */
  seller?: string | undefined;
  category?: string | undefined;
  sub?: string | undefined;
  q?: string | undefined;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  condition?: ProductCondition[] | undefined;
  inStock?: boolean | undefined;
  sort: ProductSort;
  cursor?: string | undefined;
  limit: number;
}

export interface ProductPage {
  items: ProductCard[];
  nextCursor: string | null;
}
