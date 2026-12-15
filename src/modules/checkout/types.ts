import type { FeeMode } from '../../lib/fees.js';
import type { LineSelection } from '../cart/types.js';

/** Contact and delivery details collected at checkout (PRD 5.6). A delivery order is charged the flat admin-set shipping fee; a pickup order is free and collected at the seller's address. */
export interface CheckoutContact {
  name: string;
  email: string;
  phone: string;
}
export interface CheckoutDelivery {
  address: string;
  city: string;
  state: string;
  landmark?: string | undefined;
  note?: string | undefined;
}

export type Fulfilment = 'delivery' | 'pickup';

export interface CheckoutInput {
  idempotencyKey: string;
  contact: CheckoutContact;
  fulfilment: Fulfilment;
  /** Required for delivery, ignored for pickup. */
  delivery?: CheckoutDelivery | undefined;
}

/** The caller: a signed-in buyer. */
export interface Buyer {
  userId: string;
  email: string;
  businessId: string | null;
}

export interface PlannedItem {
  productId: string;
  title: string;
  coverUrl: string | null;
  sku: string | null;
  quantity: number;
  basePriceKobo: number;
  unitPriceKobo: number;
  lineTotalKobo: number;
  selections: LineSelection[];
}

/** One seller's order as it will be stored. */
export interface PlannedOrder {
  businessId: string;
  feeMode: FeeMode;
  fulfilment: Fulfilment;
  /** Pickup only: the seller's address as it was at checkout. */
  pickupAddress: string | null;
  shippingFeeKobo: number;
  subtotalKobo: number;
  platformFeeKobo: number;
  serviceFeeKobo: number;
  totalKobo: number;
  items: PlannedItem[];
}

export interface CheckoutStart {
  checkoutId: string;
  reference: string;
  authorizationUrl: string;
  totalKobo: number;
  /** Guest tracking token (also valid for signed-in buyers). Keep it: it opens the order without an account. */
  accessToken: string;
  orders: Array<{ id: string; orderNumber: string }>;
}

export type PayOutcome = { status: 'paid' | 'pending' | 'failed'; checkoutId: string | null; reference: string };
