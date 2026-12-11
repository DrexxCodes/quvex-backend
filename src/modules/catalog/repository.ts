import { escapeLike } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import type { Cursor } from './cursor.js';
import type { Category, ProductCard, ProductCondition, ProductFilters, ProductSort, SubCategory } from './types.js';

export interface CategoryRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  image_url: string | null;
  sort_order: number;
  is_active: boolean;
  product_count: number;
  subs: Array<{ id: string; category_id: string; name: string; slug: string; sort_order: number; is_active: boolean }> | null;
}

const toSub = (s: NonNullable<CategoryRow['subs']>[number]): SubCategory => ({
  id: s.id,
  categoryId: s.category_id,
  name: s.name,
  slug: s.slug,
  sortOrder: s.sort_order,
  isActive: s.is_active,
});

export const toCategory = (r: CategoryRow): Category => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  description: r.description,
  icon: r.icon,
  imageUrl: r.image_url,
  sortOrder: r.sort_order,
  isActive: r.is_active,
  productCount: r.product_count,
  subCategories: (r.subs ?? []).map(toSub),
});

/** One query returns every category with its sub categories nested, counts included. */
export const CATEGORY_SELECT = `
  select c.id, c.name, c.slug::text as slug, c.description, c.icon, c.image_url, c.sort_order, c.is_active, c.product_count,
         coalesce((
           select json_agg(json_build_object(
                    'id', s.id, 'category_id', s.category_id, 'name', s.name, 'slug', s.slug::text,
                    'sort_order', s.sort_order, 'is_active', s.is_active
                  ) order by s.sort_order, s.name)
             from public.sub_categories s
            where s.category_id = c.id and ($1::boolean or s.is_active)
         ), '[]'::json) as subs
    from public.categories c`;

interface SortSpec {
  /** Column that carries the sort. */
  column: string;
  /** Text form returned for the cursor. */
  text: string;
  cast: string;
  dir: 'asc' | 'desc';
}

const SORTS: Record<ProductSort, SortSpec> = {
  new: { column: 'p.created_at', text: 'p.created_at::text', cast: 'timestamptz', dir: 'desc' },
  price_asc: { column: 'p.price_kobo', text: 'p.price_kobo::text', cast: 'bigint', dir: 'asc' },
  price_desc: { column: 'p.price_kobo', text: 'p.price_kobo::text', cast: 'bigint', dir: 'desc' },
  popular: { column: 'p.sales_count', text: 'p.sales_count::text', cast: 'integer', dir: 'desc' },
};

interface ProductRow {
  id: string;
  title: string;
  price_kobo: string;
  compare_at_price_kobo: string | null;
  cover_url: string | null;
  condition: ProductCondition;
  in_stock: boolean;
  needs_options: boolean;
  store_name: string;
  username: string;
  logo_url: string | null;
  cursor_value: string;
}

export const catalogRepository = {
  async listCategories(includeInactive = false): Promise<Category[]> {
    const where = includeInactive ? '' : 'where c.is_active';
    const { rows } = await db().query<CategoryRow>(`${CATEGORY_SELECT} ${where} order by c.sort_order, c.name`, [includeInactive]);
    return rows.map(toCategory);
  },

  async getCategoryBySlug(slug: string): Promise<Category | null> {
    const { rows } = await db().query<CategoryRow>(`${CATEGORY_SELECT} where c.slug = $2 and c.is_active`, [false, slug]);
    return rows[0] ? toCategory(rows[0]) : null;
  },

  /**
   * Storefront search. Every filter is a bound parameter. Only listed products from active categories and
   * non-banned businesses are visible. Keyset pagination: fetches limit + 1 rows to know if there is a next page.
   */
  async listProducts(f: ProductFilters, cursor: Cursor | null): Promise<{ rows: ProductRow[]; hasMore: boolean }> {
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where: string[] = [`p.status in ('active', 'sold_out')`, `b.status <> 'banned'`, 'c.is_active'];

    if (f.seller) where.push(`b.username = ${add(f.seller)}`);
    if (f.category) where.push(`c.slug = ${add(f.category)}`);
    if (f.sub) where.push(`s.slug = ${add(f.sub)} and s.is_active`);
    if (f.minPrice !== undefined) where.push(`p.price_kobo >= ${add(f.minPrice)}`);
    if (f.maxPrice !== undefined) where.push(`p.price_kobo <= ${add(f.maxPrice)}`);
    if (f.condition?.length) where.push(`p.condition = any(${add(f.condition)}::public.product_condition[])`);
    if (f.inStock) where.push(`p.status = 'active' and (not p.track_quantity or coalesce(p.stock_quantity, 0) > 0)`);

    // Every search word must hit the title (partial match, trigram indexed) or equal a tag.
    const terms = (f.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    for (const term of terms) {
      const like = add(`%${escapeLike(term)}%`);
      const tag = add(term);
      where.push(`(lower(p.title) like ${like} escape '\\' or p.tags @> array[${tag}]::text[])`);
    }

    const sort = SORTS[f.sort];
    if (cursor) {
      const op = sort.dir === 'desc' ? '<' : '>';
      where.push(`(${sort.column}, p.id) ${op} (${add(cursor.v)}::${sort.cast}, ${add(cursor.id)}::uuid)`);
    }

    const limit = add(f.limit + 1);
    const sql = `
      select p.id, p.title, p.price_kobo::text as price_kobo, p.compare_at_price_kobo::text as compare_at_price_kobo,
             p.cover_url, p.condition,
             (p.status = 'active' and (not p.track_quantity or coalesce(p.stock_quantity, 0) > 0)) as in_stock,
             exists (select 1 from public.variation_groups g where g.product_id = p.id and g.required
                      and exists (select 1 from public.variation_values v where v.group_id = g.id)) as needs_options,
             b.store_name, b.username::text as username, b.logo_url,
             ${sort.text} as cursor_value
        from public.products p
        join public.categories c on c.id = p.category_id
        join public.businesses b on b.id = p.business_id
        left join public.sub_categories s on s.id = p.sub_category_id
       where ${where.join(' and ')}
       order by ${sort.column} ${sort.dir}, p.id ${sort.dir}
       limit ${limit}`;

    const { rows } = await db().query<ProductRow>(sql, params);
    const hasMore = rows.length > f.limit;
    return { rows: hasMore ? rows.slice(0, f.limit) : rows, hasMore };
  },
};

export const toProductCard = (r: ProductRow): ProductCard => ({
  id: r.id,
  title: r.title,
  priceKobo: Number(r.price_kobo),
  compareAtPriceKobo: r.compare_at_price_kobo === null ? null : Number(r.compare_at_price_kobo),
  coverUrl: r.cover_url,
  condition: r.condition,
  inStock: r.in_stock,
  needsOptions: r.needs_options,
  seller: { username: r.username, storeName: r.store_name, logoUrl: r.logo_url },
});

export type { ProductRow };
