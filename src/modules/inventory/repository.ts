import type pg from 'pg';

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
