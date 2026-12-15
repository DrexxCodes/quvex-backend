import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import { mergeLines } from './pricing.js';
import { MAX_CART_LINES } from './types.js';
import type { CartLineInput, CatalogGroup, CatalogProduct } from './types.js';

type Queryable = Pick<pg.Pool, 'query'>;

interface ProductRow {
  id: string;
  title: string;
  status: string;
  price_kobo: string | null;
  cover_url: string | null;
  sku: string | null;
  track_quantity: boolean;
  stock_quantity: number | null;
  held: string;
  visible: boolean;
  business_id: string;
  owner_id: string;
  username: string;
  store_name: string;
  logo_url: string | null;
  fee_mode: 'absorb' | 'pass';
  pickup_address: string | null;
}

interface ValueRow {
  product_id: string;
  group_id: string;
  group_name: string;
  required: boolean;
  value_id: string;
  label: string;
  price_adjustment_kobo: string;
  quantity: number | null;
  held: string;
}

/**
 * Loads what pricing needs for a set of products in three queries (products, variation values, live holds), whether the
 * product is public or not: callers decide with `visible`. Reads through `q` so a checkout can read inside its own transaction.
 */
export async function loadCatalog(productIds: readonly string[], q: Queryable = db()): Promise<Map<string, CatalogProduct>> {
  const out = new Map<string, CatalogProduct>();
  if (!productIds.length) return out;

  const { rows } = await q.query<ProductRow>(
    `select p.id, p.title, p.status, p.price_kobo::text as price_kobo, p.cover_url, p.sku, p.track_quantity, p.stock_quantity,
            coalesce((select sum(r.quantity) from public.stock_reservations r
                       where r.product_id = p.id and r.variation_value_id is null and r.status = 'active' and r.expires_at > now()), 0)::text as held,
            (b.status <> 'banned' and coalesce(c.is_active, false)) as visible,
            b.id as business_id, b.owner_id, b.username::text as username, b.store_name, b.logo_url, b.fee_mode, b.pickup_address
       from public.products p
       join public.businesses b on b.id = p.business_id
       left join public.categories c on c.id = p.category_id
      where p.id = any($1::uuid[])`,
    [productIds],
  );
  for (const r of rows) {
    out.set(r.id, {
      id: r.id, title: r.title, status: r.status, priceKobo: r.price_kobo === null ? null : Number(r.price_kobo), coverUrl: r.cover_url, sku: r.sku,
      trackQuantity: r.track_quantity, stockQuantity: r.stock_quantity, held: Number(r.held), visible: r.visible,
      seller: { businessId: r.business_id, ownerId: r.owner_id, username: r.username, storeName: r.store_name, logoUrl: r.logo_url, feeMode: r.fee_mode, pickupAddress: r.pickup_address },
      groups: [],
    });
  }

  const values = await q.query<ValueRow>(
    `select g.product_id, g.id as group_id, g.name::text as group_name, g.required, v.id as value_id, v.label::text as label,
            v.price_adjustment_kobo::text as price_adjustment_kobo, v.quantity,
            coalesce((select sum(r.quantity) from public.stock_reservations r
                       where r.variation_value_id = v.id and r.status = 'active' and r.expires_at > now()), 0)::text as held
       from public.variation_groups g
       join public.variation_values v on v.group_id = g.id
      where g.product_id = any($1::uuid[])
      order by g.sort_order, g.created_at, g.id, v.sort_order, v.created_at, v.id`,
    [productIds],
  );
  for (const r of values.rows) {
    const product = out.get(r.product_id);
    if (!product) continue;
    let group: CatalogGroup | undefined = product.groups.find((g) => g.id === r.group_id);
    if (!group) {
      group = { id: r.group_id, name: r.group_name, required: r.required, values: [] };
      product.groups.push(group);
    }
    group.values.push({ id: r.value_id, label: r.label, priceAdjustmentKobo: Number(r.price_adjustment_kobo), quantity: r.quantity, held: Number(r.held) });
  }
  return out;
}

/** The saved cart of a signed-in buyer. Lines only: prices are always recomputed. */
export const cartRepository = {
  async get(userId: string): Promise<CartLineInput[]> {
    const { rows } = await db().query<{ product_id: string; quantity: number; variation_value_ids: string[] }>(
      `select i.product_id, i.quantity, i.variation_value_ids
         from public.cart_items i join public.carts c on c.id = i.cart_id
        where c.user_id = $1 order by i.created_at, i.id`,
      [userId],
    );
    return rows.map((r) => ({ productId: r.product_id, quantity: r.quantity, valueIds: r.variation_value_ids }));
  },

  /**
   * Replaces the whole saved cart in one transaction. `merge` adds the given lines to what is saved instead (quantities add up, capped).
   * Lines for products that no longer exist are dropped. At most MAX_CART_LINES lines are kept. Returns what was saved.
   */
  async save(userId: string, lines: readonly CartLineInput[], merge: boolean): Promise<CartLineInput[]> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const cart = await client.query<{ id: string }>(
        `insert into public.carts (user_id) values ($1) on conflict (user_id) do update set updated_at = now() returning id`,
        [userId],
      );
      const cartId = cart.rows[0]!.id;
      await client.query('select 1 from public.carts where id = $1 for update', [cartId]); // two tabs saving at once queue here

      let next = [...lines];
      if (merge) {
        const existing = await client.query<{ product_id: string; quantity: number; variation_value_ids: string[] }>(
          'select product_id, quantity, variation_value_ids from public.cart_items where cart_id = $1 order by created_at, id',
          [cartId],
        );
        next = [...existing.rows.map((r) => ({ productId: r.product_id, quantity: r.quantity, valueIds: r.variation_value_ids })), ...lines];
      }
      const merged = mergeLines(next);

      const alive = new Set(
        (await client.query<{ id: string }>('select id from public.products where id = any($1::uuid[])', [[...new Set(merged.map((l) => l.productId))]])).rows.map((r) => r.id),
      );
      const kept = merged.filter((l) => alive.has(l.productId)).slice(0, MAX_CART_LINES);

      await client.query('delete from public.cart_items where cart_id = $1', [cartId]);
      for (const l of kept) {
        await client.query(
          'insert into public.cart_items (cart_id, product_id, variation_value_ids, variation_key, quantity) values ($1, $2, $3::uuid[], $4, $5)',
          [cartId, l.productId, l.valueIds, l.valueIds.join(','), l.quantity],
        );
      }
      await client.query('commit');
      return kept;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
