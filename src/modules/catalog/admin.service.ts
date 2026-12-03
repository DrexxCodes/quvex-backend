import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { slugify } from '../../lib/slug.js';
import { adminCatalogRepository as repo } from './admin.repository.js';
import { catalogRepository } from './repository.js';
import type { CategoryPatch, SubCategoryPatch, Written } from './admin.repository.js';
import type { Category, SubCategory } from './types.js';

const MAX_SLUG_TRIES = 6;

/** Auto slugs get -2, -3 ... on a clash. A slug the admin typed is never changed: a clash is a 409. */
async function withUniqueSlug<T>(name: string, typed: string | undefined, attempt: (slug: string) => Promise<Written<T>>): Promise<T> {
  const base = typed ?? slugify(name);
  if (!base) throw badRequest('Could not make a URL slug from that name. Type a slug.');
  for (let i = 1; i <= (typed ? 1 : MAX_SLUG_TRIES); i++) {
    const slug = i === 1 ? base : `${base.slice(0, 56)}-${i}`;
    const res = await attempt(slug);
    if (res.ok) return res.value;
    if (res.reason === 'not_found') throw notFound('Category not found');
  }
  throw conflict(typed ? `The slug "${typed}" is already used` : 'That name is already used. Type a different slug.');
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const adminCatalogService = {
  listCategories: (): Promise<Category[]> => catalogRepository.listCategories(true),

  async requireCategory(id: string): Promise<Category> {
    const category = await repo.getCategory(id);
    if (!category) throw notFound('Category not found');
    return category;
  },

  async createCategory(input: { name: string; slug?: string | undefined; description?: string | null | undefined; icon?: string | null | undefined; imageUrl?: string | null | undefined; isActive: boolean }): Promise<Category> {
    const id = await withUniqueSlug(input.name, input.slug, (slug) => repo.createCategory({ ...input, slug }));
    return this.requireCategory(id);
  },

  async updateCategory(id: string, patch: CategoryPatch): Promise<Category> {
    const res = await repo.updateCategory(id, patch);
    if (!res.ok) {
      if (res.reason === 'slug_taken') throw conflict(`The slug "${patch.slug}" is already used`);
      throw notFound('Category not found');
    }
    return this.requireCategory(id);
  },

  async deleteCategory(id: string): Promise<void> {
    await this.requireCategory(id);
    const n = await repo.countCategoryProducts(id);
    if (n > 0) {
      throw conflict(`This category still has ${plural(n, 'product', 'products')}. Move them or turn the category off instead of deleting it.`, { products: n });
    }
    const result = await repo.deleteCategory(id);
    if (result === 'in_use') throw conflict('Products were just added to this category. Turn it off instead of deleting it.');
    if (result === 'not_found') throw notFound('Category not found');
  },

  async reorderCategories(ids: string[]): Promise<Category[]> {
    if (!(await repo.reorderCategories(ids))) throw badRequest('One or more categories do not exist');
    return this.listCategories();
  },

  async createSubCategory(categoryId: string, input: { name: string; slug?: string | undefined; isActive: boolean }): Promise<SubCategory> {
    return withUniqueSlug(input.name, input.slug, (slug) => repo.createSubCategory(categoryId, { name: input.name, slug, isActive: input.isActive }));
  },

  async updateSubCategory(id: string, patch: SubCategoryPatch): Promise<SubCategory> {
    const res = await repo.updateSubCategory(id, patch);
    if (res.ok) return res.value;
    if (res.reason === 'slug_taken') throw conflict(`The slug "${patch.slug}" is already used in this category`);
    throw notFound('Sub category not found');
  },

  async deleteSubCategory(id: string): Promise<void> {
    const n = await repo.countSubCategoryProducts(id);
    if (n > 0) {
      throw conflict(`This sub category is used by ${plural(n, 'product', 'products')}. Turn it off instead of deleting it.`, { products: n });
    }
    const result = await repo.deleteSubCategory(id);
    if (result === 'in_use') throw conflict('Products were just added to this sub category. Turn it off instead of deleting it.');
    if (result === 'not_found') throw notFound('Sub category not found');
  },

  async reorderSubCategories(categoryId: string, ids: string[]): Promise<Category> {
    await this.requireCategory(categoryId);
    if (!(await repo.reorderSubCategories(categoryId, ids))) throw badRequest('One or more sub categories do not belong to this category');
    return this.requireCategory(categoryId);
  },

  recount: async (): Promise<{ corrected: number }> => ({ corrected: await repo.recount() }),
};
