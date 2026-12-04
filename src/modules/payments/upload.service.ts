import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { paystackFailure, PaystackError } from '../../providers/paystack/index.js';
import { productsService } from '../products/service.js';
import { needsUploadPayment } from '../products/publish-rules.js';
import type { SellerContext } from '../products/types.js';
import { settingsService } from '../settings/service.js';
import { paystackConfigService, paystackFactory } from './paystack.service.js';
import { paymentsRepository as repo } from './repository.js';

export interface UploadCaller extends SellerContext {
  email: string;
}

export interface CheckoutStart {
  reference: string;
  authorizationUrl: string;
  amountKobo: number;
}

export type VerifyOutcome = { status: 'paid' | 'pending' | 'failed'; amountKobo: number; reference: string };

/** An unfinished checkout is reused for this long, so a double click never opens two payments for one product. */
const REUSE_MINUTES = 30;

const notConfigured = () => new AppError(503, 'PAYSTACK_NOT_CONFIGURED', 'Payments are not set up yet. Please try again later.');

/**
 * The publishing (upload) fee. Flow: publish answers 402 PAYMENT_REQUIRED, `start` opens a Paystack checkout, the seller
 * pays and returns to the app, `verify` settles it, then the seller publishes again. `settle` is also what the Stage 5
 * webhook calls for `charge.success`, so a seller who never returns is still credited.
 */
export const uploadPaymentService = {
  async start(ctx: UploadCaller, productId: string): Promise<CheckoutStart> {
    const settings = await settingsService.getAll();
    if (!settings.uploadPaymentEnabled) throw conflict('Publishing is free right now. You do not need to pay.');

    const product = await productsService.get(ctx, productId);
    if (!needsUploadPayment(true, product)) {
      throw conflict(product.uploadPaid ? 'The publishing fee for this product is already paid.' : `A ${product.status.replace('_', ' ')} product cannot be published, so there is nothing to pay for.`);
    }
    await productsService.assertPublishable(ctx, product); // a pending store or an unfinished product never pays

    const amountKobo = settings.uploadPaymentAmountKobo;
    const open = await repo.findReusablePending(ctx.businessId, productId, amountKobo, REUSE_MINUTES);
    if (open?.authorizationUrl) return { reference: open.reference, authorizationUrl: open.authorizationUrl, amountKobo };

    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw notConfigured();

    const payment = await repo.insertPending({ reference: `upl_${randomUUID().replaceAll('-', '')}`, amountKobo, email: ctx.email, payerId: ctx.userId, businessId: ctx.businessId, productId });
    try {
      const tx = await paystackFactory.create(secret).initialize({
        email: ctx.email,
        amountKobo,
        reference: payment.reference,
        callbackUrl: `${config.APP_URL}/dashboard/products/${productId}/edit`,
        metadata: { purpose: 'upload_fee', productId, businessId: ctx.businessId },
      });
      await repo.setAuthorizationUrl(payment.id, tx.authorizationUrl);
      return { reference: payment.reference, authorizationUrl: tx.authorizationUrl, amountKobo };
    } catch (err) {
      await repo.markFailed(payment.reference, 'initialize_failed');
      throw paystackFailure(err);
    }
  },

  /** Asks Paystack what happened to this seller's payment and settles it when it succeeded. Safe to call repeatedly. */
  async verify(ctx: UploadCaller, productId: string, reference: string): Promise<VerifyOutcome> {
    const payment = await repo.findByReference(reference);
    if (!payment || payment.businessId !== ctx.businessId || payment.productId !== productId) throw notFound('Payment not found');
    const done = (status: VerifyOutcome['status']): VerifyOutcome => ({ status, amountKobo: payment.amountKobo, reference });
    if (payment.status === 'paid') return done('paid');
    if (payment.status === 'failed') return done('failed');

    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw notConfigured();
    let tx;
    try {
      tx = await paystackFactory.create(secret).verify(reference);
    } catch (err) {
      // Paystack has no record yet: the seller has not paid, or the page was opened early.
      if (err instanceof PaystackError && err.status === 404) return done('pending');
      throw paystackFailure(err);
    }

    if (tx.status === 'success') {
      // The amount Paystack took must be exactly what we asked for. Anything else is never credited.
      if (tx.amountKobo !== payment.amountKobo || tx.currency !== 'NGN') {
        await repo.markFailed(reference, 'amount_mismatch');
        return done('failed');
      }
      await repo.settle(reference, tx.status);
      return done('paid');
    }
    if (tx.status === 'failed' || tx.status === 'reversed') {
      await repo.markFailed(reference, tx.status);
      return done('failed');
    }
    return done('pending'); // abandoned, ongoing, queued, pending: the seller can still finish or retry
  },
};
