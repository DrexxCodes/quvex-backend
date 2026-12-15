export type OrderStatus = 'pending_payment' | 'paid' | 'processing' | 'shipped' | 'delivered' | 'completed' | 'cancelled' | 'refunded' | 'disputed';

/** What the seller can do next. One step at a time: paid -> processing -> shipped -> delivered. */
export const SELLER_ACTIONS = ['process', 'ship', 'deliver'] as const;
export type SellerAction = (typeof SELLER_ACTIONS)[number];

export const SELLER_TRANSITIONS: Record<SellerAction, { from: OrderStatus; to: OrderStatus; event: string; message: string }> = {
  process: { from: 'paid', to: 'processing', event: 'order_processing', message: 'The seller is preparing your order' },
  ship: { from: 'processing', to: 'shipped', event: 'order_shipped', message: 'Your order is on its way' },
  deliver: { from: 'shipped', to: 'delivered', event: 'order_delivered', message: 'Marked as delivered' },
};

/** Statuses a buyer can confirm receipt from: it has left the seller. */
export const CONFIRMABLE: readonly OrderStatus[] = ['shipped', 'delivered'];

/** Statuses where the buyer can rate the seller: the order has been delivered. */
export const REVIEWABLE: readonly OrderStatus[] = ['delivered', 'completed'];

export const nextSellerAction = (s: OrderStatus): SellerAction | null =>
  (SELLER_ACTIONS.find((a) => SELLER_TRANSITIONS[a].from === s) ?? null);

export const SELLER_VISIBLE: readonly OrderStatus[] = ['paid', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'disputed'];
