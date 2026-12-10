export type InventoryFilter = 'all' | 'low' | 'out' | 'untracked';

export interface InventoryVariant {
  id: string;
  group: string;
  label: string;
  quantity: number | null;
  held: number;
}

export interface InventoryItem {
  id: string;
  title: string;
  coverUrl: string | null;
  sku: string | null;
  status: 'pending_review' | 'active' | 'paused' | 'sold_out';
  trackQuantity: boolean;
  stockQuantity: number | null;
  lowStockThreshold: number | null;
  /** Units held by shoppers who are paying right now. */
  held: number;
  /** An alert is open for this product (or one of its options). */
  low: boolean;
  /** Only the options that have their own count. */
  variants: InventoryVariant[];
}

export interface AlertRow {
  id: string;
  productId: string;
  title: string;
  coverUrl: string | null;
  variationLabel: string | null;
  quantity: number;
  threshold: number;
  createdAt: string;
}

export interface InventoryMovement {
  id: string;
  kind: 'initial' | 'sale' | 'restock' | 'adjustment' | 'reservation_release';
  delta: number;
  quantityAfter: number;
  note: string | null;
  variationLabel: string | null;
  createdAt: string;
}

export interface StockUpdate {
  productId: string;
  /** null or missing: the product's own stock. */
  variationValueId?: string | null | undefined;
  quantity: number;
  note?: string | undefined;
}
