import type pg from 'pg';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { db } from '../../providers/supabase/index.js';
import type { AlertRow, InventoryFilter, InventoryItem, InventoryMovement } from './types.js';

export type MovementKind = 'initial' | 'sale' | 'restock' | 'adjustment' | 'reservation_release';

/**
 * Stock is changed ONLY through the set_stock SQL function (sql/012_inventory.sql): it locks the row, writes the
 * movement and flips sold_out for tracked products. Run it on the same client as the surrounding transaction.
 */
export const inventoryRepository = {
  async setStock(
    client: pg.ClientBase,
    args: { productId: string; variationValueId?: string | null; quantity: number; kind: MovementKind; actorId: string; note?: string | null },
  ): Promise<number> {
    const { rows } = await client.query<{ set_stock: number }>('select public.set_stock($1, $2, $3, $4::public.inventory_movement_kind, $5, $6)', [
      args.productId,
      args.variationValueId ?? null,
      args.quantity,
      args.kind,
      args.note ?? null,
      args.actorId,
    ]);
    return rows[0]!.set_stock;
  },
};

/** Restock when the number goes up, adjustment when it goes down. The first value ever set is 'initial' (SQL decides). */
export const movementKind = (before: number | null, after: number): MovementKind => (before === null ? 'initial' : after > before ? 'restock' : 'adjustment');

// ------------------------------------------------------------------------------------------------- Stage 7: the seller's inventory screen
/** Products that are on the seller's shelf. Drafts and archived products are not stock yet. */
const SHELF = `('pending_review', 'active', 'paused', 'sold_out')`;
const HELD = `coalesce((select sum(r.quantity) from public.stock_reservations r where r.product_id = p.id and r.variation_value_id is null and r.status = 'active' and r.expires_at > now()), 0)`;

interface ItemRow {
  id: string;
  title: string;
  cover_url: string | null;
  sku: string | null;
  status: InventoryItem['status'];
  track_quantity: boolean;
  stock_quantity: number | null;
  low_stock_threshold: number | null;
  held: string;
  low: boolean;
  updated_at_text: string;
  variants: InventoryItem['variants'] | null;
}

const toItem = (r: ItemRow): InventoryItem => ({
  id: r.id, title: r.title, coverUrl: r.cover_url, sku: r.sku, status: r.status, trackQuantity: r.track_quantity, stockQuantity: r.stock_quantity,
  lowStockThreshold: r.low_stock_threshold, held: Number(r.held), low: r.low, variants: r.variants ?? [],
});

const FILTERS: Record<InventoryFilter, string> = {
  all: 'true',
  low: 'p.track_quantity and exists (select 1 from public.low_stock_alerts a where a.product_id = p.id and a.resolved_at is null)',
  out: 'p.track_quantity and coalesce(p.stock_quantity, 0) = 0',
  untracked: 'not p.track_quantity',
};

export const inventoryQueries = {
  async list(businessId: string, o: { filter: InventoryFilter; q?: string | undefined; limit: number; cursor?: string | undefined }) {
    const params: unknown[] = [businessId];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = [`p.business_id = $1`, `p.status in ${SHELF}`, FILTERS[o.filter]];
    if (o.q?.trim()) where.push(`p.title ilike ${add(`%${o.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`)} escape '\\'`);
    if (o.cursor) {
      const k = decodeKeyset(o.cursor);
      where.push(`(p.updated_at, p.id) < (${add(k.t)}::timestamptz, ${add(k.id)}::uuid)`);
    }
    const limit = add(o.limit + 1);
    const { rows } = await db().query<ItemRow>(
      `select p.id, p.title, p.cover_url, p.sku, p.status::text as status, p.track_quantity, p.stock_quantity, p.low_stock_threshold,
              ${HELD}::text as held,
              exists (select 1 from public.low_stock_alerts a where a.product_id = p.id and a.resolved_at is null) as low,
              p.updated_at::text as updated_at_text,
              (select json_agg(json_build_object('id', v.id, 'group', g.name, 'label', v.label, 'quantity', v.quantity,
                       'held', coalesce((select sum(r.quantity) from public.stock_reservations r where r.variation_value_id = v.id and r.status = 'active' and r.expires_at > now()), 0))
                       order by g.sort_order, g.created_at, g.id, v.sort_order, v.created_at, v.id)
                 from public.variation_groups g join public.variation_values v on v.group_id = g.id
                where g.product_id = p.id and v.quantity is not null) as variants
         from public.products p
        where ${where.join(' and ')}
        order by p.updated_at desc, p.id desc
        limit ${limit}`,
      params,
    );
    const more = rows.length > o.limit;
    const page = more ? rows.slice(0, o.limit) : rows;
    const last = page.at(-1);
    return { items: page.map(toItem), nextCursor: more && last ? encodeKeyset({ t: last.updated_at_text, id: last.id }) : null };
  },

  /** Tab counts for the whole shelf, whatever the search says. */
  async counts(businessId: string): Promise<Record<InventoryFilter, number>> {
    const { rows } = await db().query<{ all: number; low: number; out: number; untracked: number }>(
      `select count(*)::int as "all",
              count(*) filter (where ${FILTERS.low})::int as low,
              count(*) filter (where ${FILTERS.out})::int as out,
              count(*) filter (where ${FILTERS.untracked})::int as untracked
         from public.products p where p.business_id = $1 and p.status in ${SHELF}`,
      [businessId],
    );
    return rows[0]!;
  },

  /** Open alerts, newest first, with what is left right now. */
  async openAlerts(businessId: string, limit = 50): Promise<AlertRow[]> {
    const { rows } = await db().query<{ id: string; product_id: string; title: string; cover_url: string | null; label: string | null; quantity: number | null; threshold: number; created_at: Date }>(
      `select a.id, a.product_id, p.title, p.cover_url, a.variation_label as label,
              case when a.variation_value_id is null then p.stock_quantity else (select v.quantity from public.variation_values v where v.id = a.variation_value_id) end as quantity,
              a.threshold, a.created_at
         from public.low_stock_alerts a join public.products p on p.id = a.product_id
        where a.business_id = $1 and a.resolved_at is null
        order by a.created_at desc, a.id desc limit $2`,
      [businessId, limit],
    );
    return rows.map((r) => ({ id: r.id, productId: r.product_id, title: r.title, coverUrl: r.cover_url, variationLabel: r.label, quantity: r.quantity ?? 0, threshold: r.threshold, createdAt: r.created_at.toISOString() }));
  },

  async movements(businessId: string, productId: string, o: { limit: number; cursor?: string | undefined }) {
    const owned = await db().query('select 1 from public.products where id = $1 and business_id = $2', [productId, businessId]);
    if (!owned.rowCount) return null;
    const params: unknown[] = [productId];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    let keyset = '';
    if (o.cursor) {
      const k = decodeKeyset(o.cursor);
      keyset = `and (m.created_at, m.id) < (${add(k.t)}::timestamptz, ${add(k.id)}::uuid)`;
    }
    const limit = add(o.limit + 1);
    const { rows } = await db().query<{ id: string; kind: InventoryMovement['kind']; delta: number; quantity_after: number; note: string | null; variation_label: string | null; created_at: Date; created_at_text: string }>(
      `select m.id, m.kind::text as kind, m.delta, m.quantity_after, m.note, m.variation_label, m.created_at, m.created_at::text as created_at_text
         from public.inventory_movements m where m.product_id = $1 ${keyset} order by m.created_at desc, m.id desc limit ${limit}`,
      params,
    );
    const more = rows.length > o.limit;
    const page = more ? rows.slice(0, o.limit) : rows;
    const last = page.at(-1);
    return {
      items: page.map((r): InventoryMovement => ({ id: r.id, kind: r.kind, delta: r.delta, quantityAfter: r.quantity_after, note: r.note, variationLabel: r.variation_label, createdAt: r.created_at.toISOString() })),
      nextCursor: more && last ? encodeKeyset({ t: last.created_at_text, id: last.id }) : null,
    };
  },
};
