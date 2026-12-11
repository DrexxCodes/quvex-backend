import { cached, cacheKey } from '../../lib/cache.js';
import { notFound } from '../../lib/errors.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { catalogRepository, toProductCard } from './repository.js';
import type { Category, ProductCard, ProductFilters, ProductPage } from './types.js';

/** How many products the home page shows, and how long they are cached (the entry expires by itself: that is the invalidation). */
export const RECENT_LIMIT = 20;
export const RECENT_TTL_SECONDS = 300;

export const catalogService = {
  listCategories: (): Promise<Category[]> => catalogRepository.listCategories(false),

  async getCategory(slug: string): Promise<Category> {
    const category = await catalogRepository.getCategoryBySlug(slug);
    if (!category) throw notFound('Category not found');
    return category;
  },

  async listProducts(filters: ProductFilters): Promise<ProductPage> {
    const cursor = filters.cursor ? decodeCursor(filters.cursor, filters.sort) : null;
    const { rows, hasMore } = await catalogRepository.listProducts(filters, cursor);
    const last = rows.at(-1);
    return {
      items: rows.map(toProductCard),
      nextCursor: hasMore && last ? encodeCursor({ s: filters.sort, v: last.cursor_value, id: last.id }) : null,
    };
  },

  /** The newest listed products, for the home page. One database query per 5 minutes however many people open the app (when Redis is configured). */
  listRecent: (): Promise<ProductCard[]> =>
    cached(cacheKey('catalog', 'recent', String(RECENT_LIMIT)), RECENT_TTL_SECONDS, async () => (await catalogService.listProducts({ sort: 'new', limit: RECENT_LIMIT })).items),
};
