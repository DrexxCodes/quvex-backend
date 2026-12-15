import type { FastifyBaseLogger } from 'fastify';
import { db } from '../providers/supabase/index.js';
import { PaystackError } from '../providers/paystack/index.js';
import { checkoutRepository } from '../modules/checkout/repository.js';
import { settleCheckout } from '../modules/checkout/settlement.js';
import { roommatesService } from '../modules/roommates/service.js';
import { verificationService } from '../modules/verification/service.js';
import { escrowService } from '../modules/escrow/service.js';
import { ordersRepository } from '../modules/orders/repository.js';
import { paystackConfigService, paystackFactory } from '../modules/payments/paystack.service.js';
import { refundsService } from '../modules/refunds/service.js';
import { settingsService } from '../modules/settings/service.js';
import { notificationsRepository } from '../modules/notifications/repository.js';
import { notificationsService } from '../modules/notifications/service.js';
import { walletService } from '../modules/wallet/service.js';
import { webhooksService } from '../modules/webhooks/service.js';

/** Fixed advisory lock keys, one per job, so two API instances never run the same sweep at once. */
const LOCKS = { reservations: 7_100_001, reconcile: 7_100_002, webhooks: 7_100_003, autoComplete: 7_100_004, refunds: 7_100_005, transfers: 7_100_006, escrow: 7_100_007, verification: 7_100_008, notify: 7_100_009, moderation: 7_100_010, purge: 7_100_011 } as const;

/** Runs `fn` only if no other instance holds the lock. The lock lives on one pooled connection and is always released. */
export async function withLock<T>(key: number, fn: () => Promise<T>): Promise<T | null> {
  const client = await db().connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [key]);
    if (!rows[0]?.ok) return null;
    try {
      return await fn();
    } finally {
      await client.query('select pg_advisory_unlock($1)', [key]);
    }
  } finally {
    client.release();
  }
}

/** Holds past their time are marked expired. Availability already ignores them by time; this keeps the table honest. */
export async function expireReservations(): Promise<number> {
  const { rows } = await db().query<{ n: number }>('select public.expire_reservations() as n');
  return rows[0]?.n ?? 0;
}

/**
 * Checkouts still pending after the hold window plus a grace: ask Paystack. Paid → settle (the webhook may have been lost).
 * Not paid, or unknown to Paystack → cancel and release the stock. Returns how many were settled or cancelled.
 */
export async function reconcileCheckouts(graceMinutes = 5): Promise<number> {
  const settings = await settingsService.getAll();
  const stale = await checkoutRepository.stalePending(settings.reservationMinutes + graceMinutes);
  if (!stale.length) return 0;
  const secret = await paystackConfigService.getSecretKey();
  if (!secret) return 0;
  const paystack = paystackFactory.create(secret);
  let changed = 0;
  for (const c of stale) {
    try {
      const tx = await paystack.verify(c.reference);
      if (tx.status === 'success') {
        await settleCheckout(c.reference, { status: tx.status, amountKobo: tx.amountKobo, currency: tx.currency });
        changed += 1;
      } else if (tx.status !== 'ongoing' && tx.status !== 'pending' && tx.status !== 'queued') {
        if (await checkoutRepository.cancel(c.id, 'payment_timeout')) changed += 1;
      }
    } catch (err) {
      if (err instanceof PaystackError && err.status === 404) {
        if (await checkoutRepository.cancel(c.id, 'payment_timeout')) changed += 1;
      }
      // other errors: try again next sweep
    }
  }
  // Repair: money arrived but the checkout never moved on.
  for (const p of await checkoutRepository.paidPaymentsWithUnpaidCheckout()) {
    const checkout = await checkoutRepository.findByReference(p.reference);
    if (checkout && checkout.status !== 'paid') {
      const result = await checkoutRepository.fulfil(checkout.id);
      if (result === 'out_of_stock') await refundsService.refundCancelledOrders(await checkoutRepository.cancelPaidCheckout(checkout.id), p.reference);
      changed += 1;
    }
  }
  return changed;
}

export async function autoCompleteOrders(): Promise<number> {
  const settings = await settingsService.getAll();
  return ordersRepository.autoComplete(settings.orderAutoConfirmDays, 200);
}

/** Lodge sweeps: release held money whose window ended, close unpaid bookings, send refunds that never left, expire old listings. */
export async function sweepLodges(): Promise<number> {
  return (await escrowService.autoRelease()) + (await escrowService.reconcilePending()) + (await escrowService.sendStuckRefunds()) + (await escrowService.expireListings());
}

/** Stage 9 sweeps: expire old roommate posts and delete ID photos past their purge date (NDPR). */
export async function sweepVerification(): Promise<number> {
  return (await roommatesService.expire()) + (await verificationService.purgeDue());
}

/** Lifts suspensions whose time is up (audited, notified by the trigger) and queues low-stock alerts. */
export async function sweepModeration(): Promise<number> {
  const { rows } = await db().query<{ n: number }>('select public.lift_expired_suspensions() as n');
  return (rows[0]?.n ?? 0) + (await notificationsRepository.queueLowStock());
}

export interface JobHandle {
  stop: () => void;
}

/** Starts the sweeps. Called from server.ts only, never from buildApp, so tests and scripts stay quiet. */
export function startJobs(log: FastifyBaseLogger): JobHandle {
  const timers: NodeJS.Timeout[] = [];
  // One sweep at a time per process. Each sweep holds a pooled connection for its advisory lock while its own
  // queries need more, so ten sweeps firing together used to take most of the pool (and the pooler's 15 client limit).
  let queue: Promise<unknown> = Promise.resolve();
  const waiting = new Set<string>();
  const every = (name: string, key: number, ms: number, job: () => Promise<unknown>) => {
    const run = async () => {
      try {
        const out = await withLock(key, job);
        if (typeof out === 'number' && out > 0) log.info({ job: name, count: out }, 'job done');
      } catch (err) {
        log.error({ err, job: name }, 'job failed');
      }
    };
    const tick = () => {
      if (waiting.has(name)) return; // the last run of this sweep has not started yet
      waiting.add(name);
      queue = queue.then(() => {
        waiting.delete(name);
        return run();
      });
    };
    const t = setInterval(tick, ms);
    t.unref();
    timers.push(t);
  };
  every('expire-reservations', LOCKS.reservations, 60_000, expireReservations);
  every('reconcile-checkouts', LOCKS.reconcile, 120_000, () => reconcileCheckouts());
  every('retry-webhooks', LOCKS.webhooks, 60_000, () => webhooksService.retryDue());
  every('reconcile-transfers', LOCKS.transfers, 120_000, () => walletService.reconcileTransfers(log));
  every('lodge-escrow', LOCKS.escrow, 5 * 60_000, sweepLodges);
  every('verification-sweep', LOCKS.verification, 15 * 60_000, sweepVerification);
  every('notify-dispatch', LOCKS.notify, 15_000, () => notificationsService.dispatch(log));
  every('moderation-sweep', LOCKS.moderation, 60_000, sweepModeration);
  every('purge-notifications', LOCKS.purge, 15 * 60_000, () => notificationsRepository.purge());
  every('auto-complete-orders', LOCKS.autoComplete, 15 * 60_000, autoCompleteOrders);
  return { stop: () => timers.forEach(clearInterval) };
}
