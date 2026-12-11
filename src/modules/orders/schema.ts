import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';

export { errorResponse };

export const idParams = z.object({ id: z.uuid() });
export const orderIdParams = z.object({ orderId: z.uuid() });

/** Guests open an order with the signed link token (query string or header). */
export const tokenQuery = z.object({ token: z.string().trim().min(10).max(200).optional() });

export const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });

export const sellerListQuery = listQuery.extend({
  status: z.enum(['paid', 'processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'disputed']).optional(),
  q: z.string().trim().max(80).optional(),
});

export const sellerStatusBody = z.object({ action: z.enum(['process', 'ship', 'deliver']), trackingNote: z.string().trim().max(300).optional() }).strict();

const selection = z.array(z.object({ groupId: z.string(), group: z.string(), valueId: z.string(), label: z.string(), adjustmentKobo: z.number() })).default([]);

const refundView = z.object({
  id: z.uuid(), orderId: z.uuid(), orderNumber: z.string(), source: z.string(), status: z.string(), reason: z.string(), photos: z.array(z.string()),
  items: z.array(z.object({ orderItemId: z.uuid(), quantity: z.number().int(), title: z.string() })), amountKobo: z.number().int(), restock: z.boolean(),
  decidedRole: z.string().nullable(), decisionNote: z.string().nullable(), decidedAt: z.string().nullable(), escalatedAt: z.string().nullable(), escalationNote: z.string().nullable(),
  failureReason: z.string().nullable(), createdAt: z.string(), refundedAt: z.string().nullable(), can: z.object({ sellerDecide: z.boolean(), escalate: z.boolean() }),
});
export { refundView };

export const orderSummary = z.object({
  id: z.uuid(), orderNumber: z.string(), checkoutId: z.uuid(), checkoutNumber: z.string(), status: z.string(), storeName: z.string(), storeBadge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable(), totalKobo: z.number().int(), refundedKobo: z.number().int(),
  itemCount: z.number().int(), firstItem: z.string().nullable(), firstCover: z.string().nullable(), openRefunds: z.number().int(), createdAt: z.string(),
  buyerEmail: z.string().optional(), contactName: z.string().optional(),
});

export const orderDetail = z.object({
  id: z.uuid(), orderNumber: z.string(), checkoutId: z.uuid(), checkoutNumber: z.string(), status: z.string(), storeName: z.string(), storeBadge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable(),
  subtotalKobo: z.number().int(), serviceFeeKobo: z.number().int(), totalKobo: z.number().int(), refundedKobo: z.number().int(),
  trackingNote: z.string().nullable(), createdAt: z.string(), paidAt: z.string().nullable(), shippedAt: z.string().nullable(), deliveredAt: z.string().nullable(), completedAt: z.string().nullable(),
  contact: z.object({ name: z.string(), email: z.string(), phone: z.string() }),
  delivery: z.object({ address: z.string(), city: z.string(), state: z.string(), landmark: z.string().nullable(), note: z.string().nullable() }),
  items: z.array(z.object({
    id: z.uuid(), productId: z.uuid().nullable(), title: z.string(), coverUrl: z.string().nullable(), sku: z.string().nullable(), quantity: z.number().int(),
    unitPriceKobo: z.number().int(), lineTotalKobo: z.number().int(), selections: selection, refundedQuantity: z.number().int(),
  })),
  events: z.array(z.object({ id: z.uuid(), kind: z.string(), message: z.string(), actorRole: z.string().nullable(), createdAt: z.string() })),
  refunds: z.array(refundView),
  /** Seller view only: what the seller receives for this order (subtotal minus the platform fee). */
  sellerNetKobo: z.number().int().optional(),
  can: z.object({
    confirmReceived: z.boolean(),
    requestRefund: z.boolean(),
    refundWindowEndsAt: z.string().nullable(),
    sellerAction: z.enum(['process', 'ship', 'deliver']).nullable(),
  }),
});

export const orderListResponse = z.object({ items: z.array(orderSummary), nextCursor: z.string().nullable() });
export const sellerListResponse = orderListResponse.extend({ counts: z.record(z.string(), z.number().int()) });
export const orderResponse = z.object({ order: orderDetail });
export const trackResponse = z.object({ orders: z.array(orderDetail) });
