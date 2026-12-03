import { buildSet, isForeignKeyViolation, isUniqueViolation } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import { CATEGORY_SELECT, toCategory } from './repository.js';
import type { CategoryRow } from './repository.js';
import type { Category, SubCategory } from './types.js';

export interface CategoryInput {
  name: string;
  slug: string;
  description?: string | null | undefined;
  icon?: string | null | undefined;
  imageUrl?: string | null | undefined;
  isActive: boolean;
}

export type CategoryPatch = Partial<Omit<CategoryInput, 'isActive'>> & { isActive?: boolean | undefined };
export type SubCategoryPatch = { name?: string | undefined; slug?: string | undefined; isActive?: boolean | undefined };

const CATEGORY_COLUMNS = { name: 'name', slug: 'slug', description: 'description', icon: 'icon', imageUrl: 'image_url', isActive: 'is_active' };
const SUB_COLUMNS = { name: 'name', slug: 'slug', isActive: 'is_active' };

interface SubRow {
  id: string;
  category_id: string;
  name: string;
  slug: string;
  sort_order: number;
  is_active: boolean;
}
const SUB_RETURNING = 'id, category_id, name, slug::text as slug, sort_order, is_active';
const toSub = (r: SubRow): SubCategory => ({
  id: r.id,
  categoryId: r.category_id,
  name: r.name,
  slug: r.slug,
  sortOrder: r.sort_order,
  isActive: r.is_active,
});

export type Written<T> = { ok: true; value: T } | { ok: false; reason: 'slug_taken' | 'not_found' };

export const adminCatalogRepository = {
  async getCategory(id: string): Promise<Category | null> {
    const { rows } = await db().query<CategoryRow>(`${CATEGORY_SELECT} where c.id = $2`, [true, id]);
    return rows[0] ? toCategory(rows[0]) : null;
  },

  async createCategory(input: CategoryInput): Promise<Written<string>> {
    try {
      const { rows } = await db().query<{ id: string }>(
        `insert into public.categories (name, slug, description, icon, image_url, is_active, sort_order)
         values ($1, $2, $3, $4, $5, $6, (select coalesce(max(sort_order) + 1, 0) from public.categories))
         returning id`,
        [input.name, input.slug, input.description ?? null, input.icon ?? null, input.imageUrl ?? null, input.isActive],
      );
      return { ok: true, value: rows[0]!.id };
    } catch (err) {
      if (isUniqueViolation(err)) return { ok: false, reason: 'slug_taken' };
      throw err;
    }
  },

  async updateCategory(id: string, patch: CategoryPatch): Promise<Written<string>> {
    const set = buildSet(patch, CATEGORY_COLUMNS, 2);
    if (!set) return (await this.getCategory(id)) ? { ok: true, value: id } : { ok: false, reason: 'not_found' };
    try {
      const res = await db().query(`update public.categories set ${set.sql} where id = $1`, [id, ...set.values]);
      return res.rowCount ? { ok: true, value: id } : { ok: false, reason: 'not_found' };
    } catch (err) {
      if (isUniqueViolation(err)) return { ok: false, reason: 'slug_taken' };
      throw err;
    }
  },

  /** Every product counts, whatever its status: a draft in a category still blocks deleting it. */
  async countCategoryProducts(id: string): Promise<number> {
    const { rows } = await db().query<{ n: string }>('select count(*) as n from public.products where category_id = $1', [id]);
    return Number(rows[0]!.n);
  },

  async deleteCategory(id: string): Promise<'deleted' | 'not_found' | 'in_use'> {
    try {
      const res = await db().query('delete from public.categories where id = $1', [id]);
      return res.rowCount ? 'deleted' : 'not_found';
    } catch (err) {
      if (isForeignKeyViolation(err)) return 'in_use';
      throw err;
    }
  },

  async reorderCategories(ids: string[]): Promise<boolean> {
    const res = await db().query(
      `update public.categories c set sort_order = v.ord - 1
         from unnest($1::uuid[]) with ordinality as v(id, ord)
        where c.id = v.id`,
      [ids],
    );
    return res.rowCount === ids.length;
  },

  async createSubCategory(categoryId: string, input: { name: string; slug: string; isActive: boolean }): Promise<Written<SubCategory>> {
    try {
      const { rows } = await db().query<SubRow>(
        `insert into public.sub_categories (category_id, name, slug, is_active, sort_order)
         select c.id, $2, $3, $4, (select coalesce(max(s.sort_order) + 1, 0) from public.sub_categories s where s.category_id = c.id)
           from public.categories c where c.id = $1
         returning ${SUB_RETURNING}`,
        [categoryId, input.name, input.slug, input.isActive],
      );
      return rows[0] ? { ok: true, value: toSub(rows[0]) } : { ok: false, reason: 'not_found' };
    } catch (err) {
      if (isUniqueViolation(err)) return { ok: false, reason: 'slug_taken' };
      throw err;
    }
  },

  async updateSubCategory(id: string, patch: SubCategoryPatch): Promise<Written<SubCategory>> {
    const set = buildSet(patch, SUB_COLUMNS, 2);
    try {
      const { rows } = set
        ? await db().query<SubRow>(`update public.sub_categories set ${set.sql} where id = $1 returning ${SUB_RETURNING}`, [id, ...set.values])
        : await db().query<SubRow>(`select ${SUB_RETURNING} from public.sub_categories where id = $1`, [id]);
      return rows[0] ? { ok: true, value: toSub(rows[0]) } : { ok: false, reason: 'not_found' };
    } catch (err) {
      if (isUniqueViolation(err)) return { ok: false, reason: 'slug_taken' };
      throw err;
    }
  },

  async countSubCategoryProducts(id: string): Promise<number> {
    const { rows } = await db().query<{ n: string }>('select count(*) as n from public.products where sub_category_id = $1', [id]);
    return Number(rows[0]!.n);
  },

  async deleteSubCategory(id: string): Promise<'deleted' | 'not_found' | 'in_use'> {
    try {
      const res = await db().query('delete from public.sub_categories where id = $1', [id]);
      return res.rowCount ? 'deleted' : 'not_found';
    } catch (err) {
      if (isForeignKeyViolation(err)) return 'in_use';
      throw err;
    }
  },

  async reorderSubCategories(categoryId: string, ids: string[]): Promise<boolean> {
    const res = await db().query(
      `update public.sub_categories s set sort_order = v.ord - 1
         from unnest($2::uuid[]) with ordinality as v(id, ord)
        where s.id = v.id and s.category_id = $1`,
      [categoryId, ids],
    );
    return res.rowCount === ids.length;
  },

  /** Repair tool: rebuilds product_count from the products table. Returns how many categories were wrong. */
  async recount(): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.recount_categories(null) as n');
    return rows[0]!.n;
  },
};
