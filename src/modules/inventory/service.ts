import { badRequest, notFound, unprocessable } from '../../lib/errors.js';
import { db } from '../../providers/supabase/index.js';
import { inventoryQueries, inventoryRepository, movementKind } from './repository.js';
import type { InventoryFilter, StockUpdate } from './types.js';

export interface Seller {
  userId: string;
  businessId: string;
}

export const inventoryService = {
  async list(s: Seller, q: { filter: InventoryFilter; q?: string | undefined; limit: number; cursor?: string | undefined }) {
    const [page, counts] = await Promise.all([inventoryQueries.list(s.businessId, q), inventoryQueries.counts(s.businessId)]);
    return { ...page, counts };
  },

  async alerts(s: Seller) {
    return { items: await inventoryQueries.openAlerts(s.businessId) };
  },

  async movements(s: Seller, productId: string, q: { limit: number; cursor?: string | undefined }) {
    const page = await inventoryQueries.movements(s.businessId, productId, q);
    if (!page) throw notFound('Product not found');
    return page;
  },

  /**
   * Sets stock for many products or options in ONE transaction: all or nothing. Each row is locked (product first, then the option) in the
   * same order set_stock uses, the movement kind comes from the number the seller saw replaced, and unchanged rows write nothing.
   * The low stock alert is opened or closed by the database triggers, not here.
   */
  async setStock(s: Seller, updates: StockUpdate[]) {
    const seen = new Set<string>();
    for (const u of updates) {
      const key = `${u.productId}:${u.variationValueId ?? ''}`;
      if (seen.has(key)) throw badRequest('The same product or option appears twice');
      seen.add(key);
    }
    // product rows are locked in id order, so two bulk edits cannot deadlock each other
    const ordered = [...updates].sort((a, b) => (a.productId === b.productId ? (a.variationValueId ?? '').localeCompare(b.variationValueId ?? '') : a.productId.localeCompare(b.productId)));

    const client = await db().connect();
    try {
      await client.query('begin');
      let changed = 0;
      for (const u of ordered) {
        const p = await client.query<{ track_quantity: boolean; stock_quantity: number | null; status: string }>(
          'select track_quantity, stock_quantity, status::text as status from public.products where id = $1 and business_id = $2 for update',
          [u.productId, s.businessId],
        );
        const product = p.rows[0];
        if (!product || product.status === 'archived') throw notFound('Product not found');
        if (!product.track_quantity) throw unprocessable('NOT_TRACKED', 'Turn on "Track quantity" on this product before setting its stock');

        let before: number | null;
        if (u.variationValueId) {
          const v = await client.query<{ quantity: number | null }>(
            `select v.quantity from public.variation_values v join public.variation_groups g on g.id = v.group_id where v.id = $1 and g.product_id = $2 for update of v`,
            [u.variationValueId, u.productId],
          );
          if (!v.rowCount) throw notFound('Option not found on this product');
          before = v.rows[0]!.quantity;
          if (before === null) throw unprocessable('OPTION_NOT_COUNTED', 'This option has no stock count. Give it one in the product form first');
        } else {
          before = product.stock_quantity;
        }
        if (before === u.quantity) continue;
        await inventoryRepository.setStock(client, {
          productId: u.productId, variationValueId: u.variationValueId ?? null, quantity: u.quantity, kind: movementKind(before, u.quantity), actorId: s.userId, note: u.note ?? null,
        });
        changed += 1;
      }
      await client.query('commit');
      return { updated: updates.map((u) => ({ productId: u.productId, variationValueId: u.variationValueId ?? null, quantity: u.quantity })), changed };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
