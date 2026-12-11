import type pg from 'pg';
import { priceRangeKobo } from '../../lib/pricing.js';
import { buildSet, escapeLike, isForeignKeyViolation } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import { inventoryRepository, movementKind } from '../inventory/repository.js';
import type { Cursor } from './cursor.js';
import { publishIssues } from './readiness.js';
import type {
  MediaItem, ProductCounts, ProductInput, ProductListQuery, ProductStatus, SellerContext, SellerProduct, SellerProductListItem, VariationGroup,
} from './types.js';
import type { ProductCondition } from './types.js';

type Queryable = Pick<pg.Pool, 'query'>;

// ---- row shapes -------------------------------------------------------------------------------------------

interface ProductRow {
  id: string;
  status: ProductStatus;
  title: string;
  description: string | null;
  price_kobo: string | null;
  compare_at_price_kobo: string | null;
  category_id: string | null;
  sub_category_id: string | null;
  category_name: string | null;
  category_slug: string | null;
  sub_name: string | null;
  sub_slug: string | null;
  condition: ProductCondition;
  tags: string[];
  sku: string | null;
  track_quantity: boolean;
  stock_quantity: number | null;
  low_stock_threshold: number | null;
  fulfilment_note: string | null;
  rejection_reason: string | null;
  upload_paid: boolean;
  cover_url: string | null;
  created_at: Date;
  updated_at: Date;
  published_at: Date | null;
}

const PRODUCT_SELECT = `
  select p.id, p.status, p.title, p.description, p.price_kobo::text as price_kobo,
         p.compare_at_price_kobo::text as compare_at_price_kobo, p.category_id, p.sub_category_id,
         c.name as category_name, c.slug::text as category_slug, s.name as sub_name, s.slug::text as sub_slug,
         p.condition, p.tags, p.sku, p.track_quantity, p.stock_quantity, p.low_stock_threshold,
         p.fulfilment_note, p.rejection_reason, (p.upload_payment_id is not null) as upload_paid, p.cover_url, p.created_at, p.updated_at, p.published_at
    from public.products p
    left join public.categories c on c.id = p.category_id
    left join public.sub_categories s on s.id = p.sub_category_id`;

const num = (v: string | null) => (v === null ? null : Number(v));
const isLowStock = (track: boolean, stock: number | null, threshold: number | null) => track && stock !== null && threshold !== null && stock <= threshold;
const LOW_STOCK_SQL = `(p.track_quantity and p.stock_quantity is not null and p.low_stock_threshold is not null and p.stock_quantity <= p.low_stock_threshold
  and p.status in ('active', 'paused', 'sold_out'))`;

function toProduct(r: ProductRow, media: MediaItem[], groups: VariationGroup[]): SellerProduct {
  const price = num(r.price_kobo);
  const compareAt = num(r.compare_at_price_kobo);
  return {
    id: r.id,
    status: r.status,
    title: r.title,
    description: r.description,
    priceKobo: price,
    compareAtPriceKobo: compareAt,
    priceRange: price === null ? null : (({ min, max }) => ({ minKobo: min, maxKobo: max }))(priceRangeKobo(price, groups)),
    categoryId: r.category_id,
    subCategoryId: r.sub_category_id,
    category: r.category_id && r.category_name ? { id: r.category_id, name: r.category_name, slug: r.category_slug! } : null,
    subCategory: r.sub_category_id && r.sub_name ? { id: r.sub_category_id, name: r.sub_name, slug: r.sub_slug! } : null,
    condition: r.condition,
    tags: r.tags,
    sku: r.sku,
    trackQuantity: r.track_quantity,
    stockQuantity: r.stock_quantity,
    lowStockThreshold: r.low_stock_threshold,
    lowStock: isLowStock(r.track_quantity, r.stock_quantity, r.low_stock_threshold) && ['active', 'paused', 'sold_out'].includes(r.status),
    fulfilmentNote: r.fulfilment_note,
    rejectionReason: r.rejection_reason,
    uploadPaid: r.upload_paid,
    coverUrl: r.cover_url,
    media,
    variationGroups: groups,
    publishIssues: publishIssues({
      title: r.title,
      description: r.description,
      categoryId: r.category_id,
      priceKobo: price,
      compareAtPriceKobo: compareAt,
      trackQuantity: r.track_quantity,
      stockQuantity: r.stock_quantity,
      imageCount: media.filter((m) => m.kind === 'image').length,
    }),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
  };
}

async function loadProduct(q: Queryable, businessId: string, id: string, lock = false): Promise<SellerProduct | null> {
  const { rows } = await q.query<ProductRow>(`${PRODUCT_SELECT} where p.id = $1 and p.business_id = $2 ${lock ? 'for update of p' : ''}`, [id, businessId]);
  const row = rows[0];
  if (!row) return null;

  const [media, groups, values] = await Promise.all([
    q.query<{ id: string; kind: 'image' | 'video'; url: string; sort_order: number }>(
      'select id, kind, url, sort_order from public.product_media where product_id = $1 order by sort_order, created_at, id',
      [id],
    ),
    q.query<{ id: string; name: string; required: boolean; sort_order: number }>(
      'select id, name::text as name, required, sort_order from public.variation_groups where product_id = $1 order by sort_order, created_at, id',
      [id],
    ),
    q.query<{ id: string; group_id: string; label: string; price_adjustment_kobo: string; quantity: number | null; sku_suffix: string | null; image_url: string | null; sort_order: number }>(
      `select v.id, v.group_id, v.label::text as label, v.price_adjustment_kobo::text as price_adjustment_kobo, v.quantity, v.sku_suffix, v.image_url, v.sort_order
         from public.variation_values v join public.variation_groups g on g.id = v.group_id
        where g.product_id = $1 order by v.sort_order, v.created_at, v.id`,
      [id],
    ),
  ]);

  return toProduct(
    row,
    media.rows.map((m) => ({ id: m.id, kind: m.kind, url: m.url, sortOrder: m.sort_order })),
    groups.rows.map((g) => ({
      id: g.id,
      name: g.name,
      required: g.required,
      sortOrder: g.sort_order,
      values: values.rows
        .filter((v) => v.group_id === g.id)
        .map((v) => ({ id: v.id, label: v.label, priceAdjustmentKobo: Number(v.price_adjustment_kobo), quantity: v.quantity, skuSuffix: v.sku_suffix, imageUrl: v.image_url, sortOrder: v.sort_order })),
    })),
  );
}

// ---- writes -----------------------------------------------------------------------------------------------

const PRODUCT_COLUMNS = {
  title: 'title',
  description: 'description',
  categoryId: 'category_id',
  subCategoryId: 'sub_category_id',
  priceKobo: 'price_kobo',
  compareAtPriceKobo: 'compare_at_price_kobo',
  condition: 'condition',
  tags: 'tags',
  sku: 'sku',
  trackQuantity: 'track_quantity',
  lowStockThreshold: 'low_stock_threshold',
  fulfilmentNote: 'fulfilment_note',
};

/** Files that were attached before and are not any more. The service deletes the ones nothing else still uses. */
type Orphans = string[];

/**
 * Brings media, variations and stock in line with the form, inside the caller's transaction.
 * Media is keyed by URL, variation groups and values by id (an id the product does not own is treated as new,
 * so a client can never reach another product's rows).
 */
async function syncRelations(client: pg.PoolClient, ctx: SellerContext, productId: string, input: ProductInput, before: SellerProduct | null): Promise<Orphans> {
  const orphans: string[] = [];

  // media
  const keepUrls = new Set(input.media.map((m) => m.url));
  for (const m of before?.media ?? []) if (!keepUrls.has(m.url)) orphans.push(m.url);
  if (before) await client.query('delete from public.product_media where product_id = $1 and not (url = any($2::text[]))', [productId, [...keepUrls]]);
  for (const [i, m] of input.media.entries()) {
    await client.query(
      `insert into public.product_media (product_id, kind, url, sort_order) values ($1, $2, $3, $4)
       on conflict (product_id, url) do update set kind = excluded.kind, sort_order = excluded.sort_order`,
      [productId, m.kind, m.url, i],
    );
  }

  // variations
  const oldGroups = new Map((before?.variationGroups ?? []).map((g) => [g.id, g]));
  const keptGroupIds = new Set(input.variationGroups.map((g) => g.id).filter((id): id is string => Boolean(id && oldGroups.has(id))));
  const droppedGroups = [...oldGroups.values()].filter((g) => !keptGroupIds.has(g.id));
  for (const g of droppedGroups) for (const v of g.values) if (v.imageUrl) orphans.push(v.imageUrl);
  if (droppedGroups.length) await client.query('delete from public.variation_groups where product_id = $1 and id = any($2::uuid[])', [productId, droppedGroups.map((g) => g.id)]);

  for (const [gi, g] of input.variationGroups.entries()) {
    const old = g.id ? oldGroups.get(g.id) : undefined;
    let groupId: string;
    if (old) {
      groupId = old.id;
      await client.query('update public.variation_groups set name = $2, required = $3, sort_order = $4 where id = $1', [groupId, g.name, g.required, gi]);
    } else {
      const { rows } = await client.query<{ id: string }>(
        'insert into public.variation_groups (product_id, name, required, sort_order) values ($1, $2, $3, $4) returning id',
        [productId, g.name, g.required, gi],
      );
      groupId = rows[0]!.id;
    }

    const oldValues = new Map((old?.values ?? []).map((v) => [v.id, v]));
    const keptValueIds = new Set(g.values.map((v) => v.id).filter((id): id is string => Boolean(id && oldValues.has(id))));
    const droppedValues = [...oldValues.values()].filter((v) => !keptValueIds.has(v.id));
    for (const v of droppedValues) if (v.imageUrl) orphans.push(v.imageUrl);
    if (droppedValues.length) await client.query('delete from public.variation_values where group_id = $1 and id = any($2::uuid[])', [groupId, droppedValues.map((v) => v.id)]);

    for (const [vi, v] of g.values.entries()) {
      const oldValue = v.id ? oldValues.get(v.id) : undefined;
      let valueId: string;
      if (oldValue) {
        valueId = oldValue.id;
        if (oldValue.imageUrl && oldValue.imageUrl !== v.imageUrl) orphans.push(oldValue.imageUrl);
        await client.query(
          'update public.variation_values set label = $2, price_adjustment_kobo = $3, sku_suffix = $4, image_url = $5, sort_order = $6 where id = $1',
          [valueId, v.label, v.priceAdjustmentKobo, v.skuSuffix, v.imageUrl, vi],
        );
      } else {
        const { rows } = await client.query<{ id: string }>(
          'insert into public.variation_values (group_id, label, price_adjustment_kobo, sku_suffix, image_url, sort_order) values ($1, $2, $3, $4, $5, $6) returning id',
          [groupId, v.label, v.priceAdjustmentKobo, v.skuSuffix, v.imageUrl, vi],
        );
        valueId = rows[0]!.id;
      }

      // Per-variation stock only counts while the product is tracked. Untracked products keep whatever was stored.
      if (input.trackQuantity) {
        const was = oldValue?.quantity ?? null;
        if (v.quantity !== null && v.quantity !== was) {
          await inventoryRepository.setStock(client, { productId, variationValueId: valueId, quantity: v.quantity, kind: movementKind(was, v.quantity), actorId: ctx.userId });
        } else if (v.quantity === null && was !== null) {
          await client.query('update public.variation_values set quantity = null where id = $1', [valueId]);
        }
      }
    }
  }

  // product level stock
  if (input.trackQuantity && input.stockQuantity !== null && input.stockQuantity !== (before?.stockQuantity ?? null)) {
    await inventoryRepository.setStock(client, {
      productId,
      quantity: input.stockQuantity,
      kind: movementKind(before?.stockQuantity ?? null, input.stockQuantity),
      actorId: ctx.userId,
    });
  }

  // Status follows stock: an active tracked product at zero is sold out; untracking one that was only out of stock reopens it.
  await client.query(
    `update public.products
        set status = case
          when status = 'active' and track_quantity and stock_quantity = 0 then 'sold_out'::public.product_status
          when status = 'sold_out' and not track_quantity and $2::boolean and $3::boolean then 'active'::public.product_status
          else status end
      where id = $1`,
    [productId, before?.trackQuantity ?? false, before?.stockQuantity === 0],
  );

  return orphans;
}

const fkMessage = (err: unknown) => ((err as { constraint?: string }).constraint === 'products_sub_category_fk' ? 'That sub category does not belong to the chosen category' : 'That category does not exist');

async function inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export type WriteResult = { ok: true; product: SellerProduct; orphans: Orphans } | { ok: false; reason: 'not_found' | 'bad_category'; message?: string };

export const productsRepository = {
  get: (businessId: string, id: string): Promise<SellerProduct | null> => loadProduct(db(), businessId, id),

  /** Any seller's product, for admin review. Never expose this through a seller route. */
  async getAny(id: string): Promise<SellerProduct | null> {
    const { rows } = await db().query<{ business_id: string }>('select business_id from public.products where id = $1', [id]);
    return rows[0] ? loadProduct(db(), rows[0].business_id, id) : null;
  },

  async getBusinessGate(businessId: string): Promise<{ status: 'pending' | 'active' | 'suspended' | 'banned'; blockPublishing: boolean } | null> {
    const { rows } = await db().query<{ status: 'pending' | 'active' | 'suspended' | 'banned'; block_publishing: boolean }>(
      'select status, block_publishing from public.businesses where id = $1',
      [businessId],
    );
    return rows[0] ? { status: rows[0].status, blockPublishing: rows[0].block_publishing } : null;
  },

  /** Is this category (and optional sub category) one a seller may use? Inactive ones are not offered. */
  async categoryUsable(categoryId: string, subCategoryId: string | null): Promise<boolean> {
    const { rows } = await db().query<{ ok: boolean }>(
      `select (c.is_active and ($2::uuid is null or exists (select 1 from public.sub_categories s where s.id = $2 and s.category_id = c.id and s.is_active))) as ok
         from public.categories c where c.id = $1`,
      [categoryId, subCategoryId],
    );
    return rows[0]?.ok === true;
  },

  async create(ctx: SellerContext, input: ProductInput, title: string): Promise<WriteResult> {
    try {
      return await inTransaction(async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `insert into public.products (business_id, title, description, category_id, sub_category_id, price_kobo, compare_at_price_kobo,
                                        condition, tags, sku, track_quantity, low_stock_threshold, fulfilment_note, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'draft') returning id`,
          [ctx.businessId, title, input.description, input.categoryId, input.subCategoryId, input.priceKobo, input.compareAtPriceKobo, input.condition, input.tags, input.sku, input.trackQuantity, input.lowStockThreshold, input.fulfilmentNote],
        );
        const id = rows[0]!.id;
        const orphans = await syncRelations(client, ctx, id, input, null);
        return { ok: true as const, product: (await loadProduct(client, ctx.businessId, id))!, orphans };
      });
    } catch (err) {
      if (isForeignKeyViolation(err)) return { ok: false, reason: 'bad_category', message: fkMessage(err) };
      throw err;
    }
  },

  /** Whole-product save. `validate` runs against the locked current row and may veto the write by throwing. */
  async update(ctx: SellerContext, id: string, input: ProductInput, title: string, validate: (current: SellerProduct) => void | Promise<void>): Promise<WriteResult> {
    try {
      return await inTransaction(async (client) => {
        const before = await loadProduct(client, ctx.businessId, id, true);
        if (!before) return { ok: false as const, reason: 'not_found' as const };
        await validate(before);

        const set = buildSet({ ...input, title }, PRODUCT_COLUMNS);
        if (set) await client.query(`update public.products set ${set.sql} where id = $${set.values.length + 1}`, [...set.values, id]);
        const orphans = await syncRelations(client, ctx, id, input, before);
        return { ok: true as const, product: (await loadProduct(client, ctx.businessId, id))!, orphans };
      });
    } catch (err) {
      if (isForeignKeyViolation(err)) return { ok: false, reason: 'bad_category', message: fkMessage(err) };
      throw err;
    }
  },

  /** Compare-and-set: only moves the product if it is still in the status the caller saw. Returns false when it was not. */
  async setStatus(businessId: string, id: string, from: ProductStatus, to: ProductStatus): Promise<boolean> {
    const { rowCount } = await db().query(
      `update public.products
          set status = $4::public.product_status,
              published_at = case when $4::text in ('active', 'sold_out') then coalesce(published_at, now()) else published_at end
        where id = $1 and business_id = $2 and status = $3::public.product_status`,
      [id, businessId, from, to],
    );
    return (rowCount ?? 0) > 0;
  },

  /** Deletes a product in one of `allowed` statuses. Returns the media URLs it had (for cleanup), or null if nothing was deleted. */
  async remove(businessId: string, id: string, allowed: ProductStatus[]): Promise<string[] | null> {
    return inTransaction(async (client) => {
      const urls = await client.query<{ url: string }>(
        `select m.url from public.product_media m join public.products p on p.id = m.product_id where p.id = $1 and p.business_id = $2
         union select v.image_url from public.variation_values v join public.variation_groups g on g.id = v.group_id join public.products p on p.id = g.product_id
          where p.id = $1 and p.business_id = $2 and v.image_url is not null`,
        [id, businessId],
      );
      const { rowCount } = await client.query('delete from public.products where id = $1 and business_id = $2 and status = any($3::public.product_status[])', [id, businessId, allowed]);
      return (rowCount ?? 0) > 0 ? urls.rows.map((r) => r.url) : null;
    });
  },

  /** Of these URLs, the ones no product or variation still points at. Safe to delete from storage. */
  async unreferencedUrls(urls: string[]): Promise<string[]> {
    if (!urls.length) return [];
    const { rows } = await db().query<{ url: string }>(
      `select url from public.product_media where url = any($1::text[])
       union select url from public.lodge_media where url = any($1::text[])
       union select url from public.roommate_media where url = any($1::text[])
       union select image_url from public.variation_values where image_url = any($1::text[])`,
      [urls],
    );
    const used = new Set(rows.map((r) => r.url));
    return [...new Set(urls)].filter((u) => !used.has(u));
  },

  async list(businessId: string, f: ProductListQuery, cursor: Cursor | null): Promise<{ rows: Array<SellerProductListItem & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [businessId];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = ['p.business_id = $1'];
    if (f.status) where.push(`p.status = ${add(f.status)}::public.product_status`);
    if (f.lowStock) where.push(LOW_STOCK_SQL);
    for (const term of (f.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5)) {
      where.push(`lower(p.title) like ${add(`%${escapeLike(term)}%`)} escape '\\'`);
    }
    if (cursor) where.push(`(p.updated_at, p.id) < (${add(cursor.v)}::timestamptz, ${add(cursor.id)}::uuid)`);
    const limit = add(f.limit + 1);

    const { rows } = await db().query<{
      id: string; status: ProductStatus; title: string; price_kobo: string | null; price_max_kobo: string | null; cover_url: string | null; category_name: string | null;
      track_quantity: boolean; stock_quantity: number | null; low_stock_threshold: number | null; variation_count: number; created_at: Date; updated_at: Date; cursor_value: string;
    }>(
      `select p.id, p.status, p.title, p.price_kobo::text as price_kobo,
              (p.price_kobo + coalesce((select sum(m.mx) from (
                 select max(v.price_adjustment_kobo) as mx from public.variation_groups g
                   join public.variation_values v on v.group_id = g.id where g.product_id = p.id group by g.id) m), 0))::text as price_max_kobo,
              p.cover_url, c.name as category_name, p.track_quantity, p.stock_quantity, p.low_stock_threshold,
              (select count(*)::int from public.variation_groups g where g.product_id = p.id) as variation_count,
              p.created_at, p.updated_at, p.updated_at::text as cursor_value
         from public.products p left join public.categories c on c.id = p.category_id
        where ${where.join(' and ')}
        order by p.updated_at desc, p.id desc
        limit ${limit}`,
      params,
    );
    const hasMore = rows.length > f.limit;
    const page = hasMore ? rows.slice(0, f.limit) : rows;
    return {
      hasMore,
      rows: page.map((r) => ({
        id: r.id,
        status: r.status,
        title: r.title,
        priceKobo: num(r.price_kobo),
        priceMaxKobo: num(r.price_max_kobo),
        coverUrl: r.cover_url,
        categoryName: r.category_name,
        trackQuantity: r.track_quantity,
        stockQuantity: r.stock_quantity,
        lowStockThreshold: r.low_stock_threshold,
        lowStock: isLowStock(r.track_quantity, r.stock_quantity, r.low_stock_threshold) && ['active', 'paused', 'sold_out'].includes(r.status),
        variationCount: r.variation_count,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
        cursorValue: r.cursor_value,
      })),
    };
  },

  async counts(businessId: string): Promise<ProductCounts> {
    const { rows } = await db().query<Record<keyof ProductCounts, number>>(
      `select count(*)::int as "all",
              count(*) filter (where p.status = 'draft')::int as draft,
              count(*) filter (where p.status = 'pending_review')::int as pending_review,
              count(*) filter (where p.status = 'active')::int as active,
              count(*) filter (where p.status = 'rejected')::int as rejected,
              count(*) filter (where p.status = 'paused')::int as paused,
              count(*) filter (where p.status = 'sold_out')::int as sold_out,
              count(*) filter (where p.status = 'archived')::int as archived,
              count(*) filter (where ${LOW_STOCK_SQL})::int as "lowStock"
         from public.products p where p.business_id = $1`,
      [businessId],
    );
    return rows[0]!;
  },
};
