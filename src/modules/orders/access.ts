import { config } from '../../config/index.js';
import { secretsUnavailable, signToken, verifyToken } from '../../lib/crypto.js';
import { notFound } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';

export const ORDER_TOKEN_SCOPE = 'order-access';

/** The link token for one checkout. The buyer (guest or not) can open the order and ask for refunds with it. Nothing is stored. */
export function accessTokenFor(checkoutId: string): string {
  if (!config.SECRET_ENCRYPTION_KEY) throw secretsUnavailable();
  return signToken(ORDER_TOKEN_SCOPE, checkoutId, config.SECRET_ENCRYPTION_KEY);
}

/** Who is asking about a buyer's order: a signed-in account and/or the signed link token. */
export interface BuyerAccess {
  auth: AuthContext | null;
  token?: string | undefined;
}

/**
 * Decides whether the caller may act as the buyer of this order. The owner (by account) or anyone holding the order link.
 * Everyone else gets 404, never 403, so nobody can probe which order ids exist.
 */
export function buyerRole(order: { buyerId: string | null; checkoutId: string }, access: BuyerAccess): 'buyer' | 'guest' {
  if (access.auth && order.buyerId && order.buyerId === access.auth.userId) return 'buyer';
  if (access.token && config.SECRET_ENCRYPTION_KEY && verifyToken(ORDER_TOKEN_SCOPE, order.checkoutId, access.token, config.SECRET_ENCRYPTION_KEY)) {
    return order.buyerId ? 'buyer' : 'guest';
  }
  throw notFound('Order not found');
}
