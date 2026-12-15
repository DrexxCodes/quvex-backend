import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { secretsUnavailable } from '../../lib/crypto.js';
import { AppError, conflict, forbidden, unprocessable } from '../../lib/errors.js';
import { PaystackError, paystackFailure } from '../../providers/paystack/index.js';
import { paystackConfigService, paystackFactory } from '../payments/paystack.service.js';
import { accessTokenFor } from '../orders/access.js';
import { settingsService } from '../settings/service.js';
import type { AuthContext } from '../auth/types.js';
import { checkoutRepository as repo, readOutOfStock } from './repository.js';
import { settleCheckout } from './settlement.js';
import type { CheckoutInput, CheckoutStart, PayOutcome } from './types.js';
import type { CartLineInput } from '../cart/types.js';

/** Paystack takes nothing under NGN 100. */
export const MIN_ORDER_KOBO = 10_000;

const notConfigured = () => new AppError(503, 'PAYSTACK_NOT_CONFIGURED', 'Payments are not set up yet. Please try again later.');
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

export const checkoutService = {
  /**
   * Starts the one Paystack payment for a whole cart. The buyer must be signed in (the route answers 401 to guests); admins cannot buy.
   * Order of events, all decided by the SERVER from the lines alone (never from prices the browser sends):
   *  1. reprice and plan one order per seller, check stock and take the holds, all in one transaction
   *  2. open the Paystack checkout. If Paystack fails, the holds are released and the orders cancelled
   * A repeated click with the same idempotency key returns the same payment page.
   */
  async start(buyer: AuthContext, input: CheckoutInput & { items: CartLineInput[] }): Promise<CheckoutStart> {
    if (buyer.role === 'admin') throw forbidden('Admin accounts cannot place orders. Use a buyer account.');

    const existing = await repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (existing.buyer_id !== buyer.userId) throw conflict('This checkout key is already in use. Please try again.');
      if (existing.status === 'pending' && existing.payment_status === 'pending' && existing.authorization_url) {
        return {
          checkoutId: existing.id, reference: existing.reference, authorizationUrl: existing.authorization_url, totalKobo: Number(existing.total_kobo),
          accessToken: accessTokenFor(existing.id), orders: await repo.ordersOf(existing.id),
        };
      }
      throw conflict('This checkout was already completed or cancelled. Please start a new one.');
    }

    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw notConfigured();
    if (!config.SECRET_ENCRYPTION_KEY) throw secretsUnavailable(); // order links cannot be signed: stop before any stock is held

    const settings = await settingsService.getAll();
    const reference = `ord_${randomUUID().replaceAll('-', '')}`;

    let created;
    try {
      created = await repo.create({
        reference,
        idempotencyKey: input.idempotencyKey,
        buyerId: buyer.userId,
        buyerEmail: input.contact.email,
        buyerBusinessId: buyer.business?.id ?? null,
        contact: input.contact,
        fulfilment: input.fulfilment,
        delivery: input.fulfilment === 'delivery' ? (input.delivery ?? null) : null,
        shippingFeeKobo: settings.shippingFeeKobo,
        singleSeller: true,
        lines: input.items,
        fees: { feePercentBps: settings.feePercentBps, feeFlatKobo: settings.feeFlatKobo },
        reservationMinutes: settings.reservationMinutes,
        minimumKobo: MIN_ORDER_KOBO,
      });
    } catch (err) {
      const oos = readOutOfStock(err);
      if (oos) throw new AppError(409, 'OUT_OF_STOCK', oos.available > 0 ? `Only ${oos.available} left. Please lower the quantity.` : 'An item in your cart just sold out.', oos);
      if (isUniqueViolation(err)) throw conflict('Your payment is already being prepared. Please wait a moment and try again.');
      throw err;
    }

    if (!created.ok) {
      if (created.reason === 'changed') throw new AppError(409, 'CART_CHANGED', 'Something in your cart changed. Please review it and try again.', { lines: created.lines });
      if (created.reason === 'no_pickup') throw unprocessable('PICKUP_UNAVAILABLE', 'This seller has not set a pickup address. Choose delivery instead.');
      if (created.reason === 'several_sellers') throw unprocessable('ONE_SELLER_ONLY', 'You can only buy from one seller at a time. Check out one store, then the next.');
      throw unprocessable('BELOW_MINIMUM', 'Orders must be at least ₦100.');
    }

    try {
      const tx = await paystackFactory.create(secret).initialize({
        email: input.contact.email,
        amountKobo: created.totalKobo,
        reference,
        callbackUrl: `${config.APP_URL}/checkout/return`,
        metadata: { purpose: 'order', checkoutId: created.checkoutId },
      });
      await repo.setAuthorizationUrl(created.paymentId, tx.authorizationUrl);
      return {
        checkoutId: created.checkoutId, reference, authorizationUrl: tx.authorizationUrl, totalKobo: created.totalKobo,
        accessToken: accessTokenFor(created.checkoutId), orders: created.orders,
      };
    } catch (err) {
      await repo.cancel(created.checkoutId, 'payment_init_failed');
      throw paystackFailure(err);
    }
  },

  /**
   * The buyer came back from Paystack (or the page asks again). Already paid: answer at once. Otherwise ask Paystack and settle.
   * Safe to call over and over, and safe next to the webhook doing the same thing.
   */
  async verify(reference: string): Promise<PayOutcome> {
    const checkout = await repo.findByReference(reference);
    if (!checkout) return { status: 'failed', checkoutId: null, reference };
    if (checkout.status === 'paid') return { status: 'paid', checkoutId: checkout.id, reference };

    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw notConfigured();
    let tx;
    try {
      tx = await paystackFactory.create(secret).verify(reference);
    } catch (err) {
      // Paystack has no record yet: the buyer has not paid, or the return page opened early.
      if (err instanceof PaystackError && err.status === 404) return { status: 'pending', checkoutId: checkout.id, reference };
      throw paystackFailure(err);
    }
    return settleCheckout(reference, { status: tx.status, amountKobo: tx.amountKobo, currency: tx.currency });
  },
};
