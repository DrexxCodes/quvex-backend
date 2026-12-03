import { notFound } from '../../lib/errors.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { catalogRepository, toProductCard } from './repository.js';
import type { Category, ProductFilters, ProductPage } from './types.js';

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
};
