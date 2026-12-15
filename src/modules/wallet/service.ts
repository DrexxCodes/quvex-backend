import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config/index.js';
import { secretsUnavailable } from '../../lib/crypto.js';
import { AppError, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { orderTotals } from '../../lib/fees.js';
import { lagosDay, monthRange } from '../../lib/lagos.js';
import { formatKobo } from '../../lib/money.js';
import { payoutFeeKobo } from '../../lib/payout-fee.js';
import { readPayload, signPayload } from '../../lib/signed.js';
import { PaystackError, paystackFailure } from '../../providers/paystack/index.js';
import { auditRepository } from '../audit/repository.js';
import type { AuthContext } from '../auth/types.js';
import { paystackConfigService, paystackFactory } from '../payments/paystack.service.js';
import { escrowRepository } from '../escrow/repository.js';
import { settingsService } from '../settings/service.js';
import { pinService } from './pin.service.js';
import { walletRepository as repo } from './repository.js';
import { dayState, withdrawBlock } from './rules.js';
import type { Actor, DayTotals, WithdrawalRow } from './types.js';

const ACCOUNT_SCOPE = 'account-validated';
const CONFIRM_SCOPE = 'withdraw-confirm';
export const VALIDATION_TTL_SECONDS = 30 * 60;
export const CONFIRM_TTL_SECONDS = 120;
const BANK_CACHE_HOURS = 24;

const passphrase = (): string => {
  if (!config.SECRET_ENCRYPTION_KEY) throw secretsUnavailable();
  return config.SECRET_ENCRYPTION_KEY;
};

const maskAccount = (n: string) => `••••••${n.slice(-4)}`;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** What the seller may see of a withdrawal: the account number is masked. */
export const toSellerView = (w: WithdrawalRow) => ({
  id: w.id, saleDay: w.saleDay, amountKobo: w.amountKobo, feeKobo: w.feeKobo, feePayer: w.feePayer, payoutKobo: w.payoutKobo, status: w.status,
  bankName: w.bankName, accountNumber: maskAccount(w.accountNumber), accountName: w.accountName, failureReason: w.failureReason, createdAt: w.createdAt, completedAt: w.completedAt,
});
export const toAdminView = (w: WithdrawalRow) => ({ ...toSellerView(w), businessId: w.businessId, storeName: w.storeName, reference: w.reference });

const actorOf = (auth: AuthContext): Actor => ({ id: auth.userId, email: auth.email });
const businessOf = (auth: AuthContext) => {
  if (!auth.business) throw forbidden('A business profile is required');
  return auth.business;
};

async function paystackClient() {
  const secret = await paystackConfigService.getSecretKey();
  if (!secret) throw new AppError(503, 'PAYSTACK_NOT_CONFIGURED', 'Payments are not set up yet, so payouts are unavailable.');
  return paystackFactory.create(secret);
}

/** Paystack can list the same bank code twice, and the code is what we pay to. Keep the first of each. Also cleans an older cached copy. */
function uniqueByCode<T extends { code: string }>(banks: T[]): T[] {
  const seen = new Set<string>();
  return banks.filter((b) => (seen.has(b.code) ? false : (seen.add(b.code), true)));
}

/** The Paystack bank list, kept 24 hours. If Paystack is down an older copy is better than nothing. */
export async function bankList() {
  const fresh = await repo.cachedBanks(BANK_CACHE_HOURS);
  if (fresh) return uniqueByCode(fresh);
  try {
    const banks = uniqueByCode((await (await paystackClient()).listBanks()).sort((a, b) => a.name.localeCompare(b.name)));
    if (banks.length) await repo.saveBanks(banks);
    return banks;
  } catch (err) {
    const stale = await repo.staleBanks();
    if (stale) return uniqueByCode(stale);
    throw err instanceof AppError ? err : paystackFailure(err);
  }
}

const withOwed = (t: DayTotals) => ({
  ...t,
  withdrawableKobo: Math.max(0, t.withdrawableKobo),
  owedKobo: Math.max(0, -t.withdrawableKobo),
});

export const walletService = {
  // ------------------------------------------------------------------------------------ read
  async summary(auth: AuthContext) {
    const biz = businessOf(auth);
    const [balances, settings, feeMode, security, escrow] = await Promise.all([repo.balances(biz.id), settingsService.getAll(), repo.feeMode(biz.id), pinService.status(biz.id), escrowRepository.heldTotals({ businessId: biz.id })]);
    const blocked = withdrawBlock({ businessStatus: biz.status, pinSet: true, pinLockedUntil: null, owing: balances.availableKobo < 0, freeze: null });
    return {
      balances: { withdrawableKobo: Math.max(0, balances.withdrawableKobo), pendingKobo: balances.pendingKobo, heldKobo: balances.heldKobo, withdrawnKobo: balances.withdrawnKobo, availableKobo: balances.availableKobo, owedKobo: Math.max(0, -balances.availableKobo) },
      escrow, holdPeriodDays: settings.holdPeriodDays, minWithdrawalKobo: settings.minWithdrawalKobo, feeMode, security, blocked,
    };
  },

  /** One request per month: per-day totals from one SQL function, plus the freezes that touch the month. */
  async calendar(auth: AuthContext, month: string) {
    const biz = businessOf(auth);
    const { from, to } = monthRange(month);
    const [totals, freezes, balances, security] = await Promise.all([repo.dayTotals(biz.id, from, to), repo.freezesInWindow(biz.id, from, to), repo.balances(biz.id), pinService.status(biz.id)]);

    const dayFreeze = new Map<string, { scope: 'seller_day' | 'global_day'; reason: string }>();
    for (const f of freezes) if (f.day && f.scope !== 'payout_date' && !dayFreeze.has(f.day)) dayFreeze.set(f.day, { scope: f.scope as 'seller_day' | 'global_day', reason: f.reason });
    const byDay = new Map(totals.map((t) => [t.day, t]));
    for (const day of dayFreeze.keys()) if (!byDay.has(day)) byDay.set(day, { day, orders: 0, grossKobo: 0, feesKobo: 0, refundsKobo: 0, netKobo: 0, withdrawableKobo: 0, pendingKobo: 0, heldKobo: 0, withdrawnKobo: 0, unlocksAt: null });

    const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).map((t) => {
      const f = dayFreeze.get(t.day) ?? null;
      return { ...withOwed(t), state: dayState(t, Boolean(f)), freeze: f ? { scope: f.scope, reason: f.reason, resumesOn: null } : null };
    });

    const today = lagosDay();
    const pf = freezes.find((f) => f.scope === 'payout_date' && f.dateFrom! <= today && f.dateTo! >= today);
    const payoutDateFreeze = pf ? { scope: 'payout_date' as const, reason: pf.reason, resumesOn: addDays(pf.dateTo!, 1) } : null;
    const blocked = withdrawBlock({ businessStatus: biz.status, pinSet: true, pinLockedUntil: null, owing: balances.availableKobo < 0, freeze: null });

    return {
      month, days,
      summary: {
        salesKobo: days.reduce((s, d) => s + d.grossKobo, 0),
        withdrawableKobo: days.reduce((s, d) => s + d.withdrawableKobo, 0),
        pendingKobo: days.reduce((s, d) => s + d.pendingKobo + d.heldKobo, 0),
        withdrawnKobo: days.reduce((s, d) => s + d.withdrawnKobo, 0),
      },
      viewOnly: { blocked, payoutDateFreeze, pinLockedUntil: security.pinLockedUntil },
    };
  },

  /** Everything the day sheet shows: totals, orders, earlier withdrawals, the payout fee line, and why (if at all) it cannot be done. */
  async day(auth: AuthContext, day: string) {
    const biz = businessOf(auth);
    const today = lagosDay();
    const [totals, orders, withdrawals, settings, feeCfg, balances, security, freeze] = await Promise.all([
      repo.dayTotals(biz.id, day, day), repo.dayOrders(biz.id, day), repo.withdrawalsForDay(biz.id, day), settingsService.getAll(), repo.feeConfig(),
      repo.balances(biz.id), pinService.status(biz.id), repo.activeFreeze(biz.id, day, today),
    ]);
    const t = withOwed(totals[0] ?? { day, orders: 0, grossKobo: 0, feesKobo: 0, refundsKobo: 0, netKobo: 0, withdrawableKobo: 0, pendingKobo: 0, heldKobo: 0, withdrawnKobo: 0, unlocksAt: null });
    const amount = t.withdrawableKobo;
    const fee = amount > 0 ? payoutFeeKobo(amount, feeCfg.tiers, feeCfg.flatOverrideKobo) : 0;
    const blocked = withdrawBlock({
      businessStatus: biz.status, pinSet: security.pinSet, pinLockedUntil: security.pinLockedUntil, owing: balances.availableKobo < 0,
      freeze, futureDay: day > today, amountKobo: amount, minKobo: settings.minWithdrawalKobo,
    });
    return {
      day,
      totals: { ...t, state: dayState(t, freeze !== null && freeze.scope !== 'payout_date'), freeze: freeze && freeze.scope !== 'payout_date' ? { scope: freeze.scope, reason: freeze.reason, resumesOn: null } : null },
      orders, withdrawals: withdrawals.map(toSellerView),
      payout: { amountKobo: amount, feeKobo: fee, feePayer: settings.payoutFeePayer, receiveKobo: settings.payoutFeePayer === 'seller' ? Math.max(0, amount - fee) : amount, minimumKobo: settings.minWithdrawalKobo },
      blocked,
    };
  },

  async history(auth: AuthContext, limit: number, cursor: string | undefined) {
    const { rows, nextCursor } = await repo.listWithdrawals({ businessId: businessOf(auth).id }, limit, cursor);
    return { items: rows.map(toSellerView), nextCursor };
  },

  // ------------------------------------------------------------------------------------ banks
  async banks() {
    return { banks: await bankList() };
  },

  async accounts(auth: AuthContext) {
    return { accounts: (await repo.accounts(businessOf(auth).id)).map((a) => ({ id: a.id, bankCode: a.bankCode, bankName: a.bankName, accountNumber: maskAccount(a.accountNumber), accountName: a.accountName })) };
  },

  async removeAccount(auth: AuthContext, id: string) {
    if (!(await repo.deleteAccount(businessOf(auth).id, id))) throw notFound('Account not found');
  },

  /**
   * Resolves the account name with Paystack (GET /bank/resolve) and returns a signed proof that THIS account was validated for THIS store
   * in the last 30 minutes. The withdrawal call must carry it. The name is not compared with the business name (PRD 5.8.1).
   */
  async resolveAccount(auth: AuthContext, input: { bankCode: string; accountNumber: string }) {
    const biz = businessOf(auth);
    const banks = await bankList();
    const bank = banks.find((b) => b.code === input.bankCode);
    if (!bank) throw unprocessable('BANK_UNKNOWN', 'Choose a bank from the list.');
    let resolved;
    try {
      resolved = await (await paystackClient()).resolveAccount(input.accountNumber, input.bankCode);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof PaystackError && (err.status === 422 || err.status === 400 || err.status === 404)) throw unprocessable('ACCOUNT_NOT_FOUND', 'Paystack could not find this account. Check the bank and the number.');
      throw paystackFailure(err);
    }
    const validationToken = signPayload(ACCOUNT_SCOPE, { b: biz.id, c: input.bankCode, a: input.accountNumber, n: resolved.accountName }, VALIDATION_TTL_SECONDS, passphrase());
    return { accountName: resolved.accountName, bankName: bank.name, validationToken };
  },

  // ------------------------------------------------------------------------------------ withdraw
  /** Step one of the PIN pad: a correct PIN earns a short-lived token bound to this store, this day and this request key. */
  async confirmPin(auth: AuthContext, input: { pin: string; day: string; idempotencyKey: string }) {
    const biz = businessOf(auth);
    if (biz.status !== 'active') throw forbidden(withdrawBlock({ businessStatus: biz.status, pinSet: true, pinLockedUntil: null, owing: false, freeze: null })!.message);
    await pinService.verify(biz.id, actorOf(auth), input.pin);
    const confirmToken = signPayload(CONFIRM_SCOPE, { b: biz.id, d: input.day, k: input.idempotencyKey }, CONFIRM_TTL_SECONDS, passphrase());
    return { confirmToken, expiresInSeconds: CONFIRM_TTL_SECONDS };
  },

  /**
   * Withdraw everything of one sale day. Every rule is checked here, whatever the screen said (PRD 5.8.1). The seller's wallet is locked
   * inside Postgres, the day's entries are linked to this withdrawal exactly once, and the same idempotency key returns the same result.
   */
  async withdraw(
    auth: AuthContext, log: FastifyBaseLogger,
    input: { day: string; expectedKobo: number; idempotencyKey: string; validationToken: string; confirmToken: string; saveAccount: boolean },
  ) {
    const biz = businessOf(auth);
    const actor = actorOf(auth);

    // A retry of a request that already worked returns that withdrawal, whatever has changed since.
    const prior = await repo.withdrawalByKey(biz.id, input.idempotencyKey);
    if (prior) return { withdrawal: toSellerView(prior), replay: true };

    const today = lagosDay();
    const [settings, feeCfg, balances, security, freeze] = await Promise.all([settingsService.getAll(), repo.feeConfig(), repo.balances(biz.id), pinService.status(biz.id), repo.activeFreeze(biz.id, input.day, today)]);
    const block = withdrawBlock({
      businessStatus: biz.status, pinSet: security.pinSet, pinLockedUntil: security.pinLockedUntil, owing: balances.availableKobo < 0, freeze,
      futureDay: input.day > today, amountKobo: input.expectedKobo, minKobo: settings.minWithdrawalKobo,
    });
    if (block) {
      const status = block.code === 'business_status' ? 403 : block.code === 'pin_locked' || block.code === 'payout_frozen' ? 423 : 422;
      throw new AppError(status, block.code.toUpperCase(), block.message, security.pinLockedUntil ? { lockedUntil: security.pinLockedUntil } : undefined);
    }

    const proof = readPayload(ACCOUNT_SCOPE, input.validationToken, passphrase());
    if (!proof || proof.b !== biz.id) throw unprocessable('ACCOUNT_NOT_VALIDATED', 'Check your bank account again before withdrawing.');
    const confirm = readPayload(CONFIRM_SCOPE, input.confirmToken, passphrase());
    if (!confirm || confirm.b !== biz.id || confirm.d !== input.day || confirm.k !== input.idempotencyKey) throw unprocessable('PIN_CONFIRMATION_INVALID', 'Enter your PIN again to confirm this withdrawal.');

    const bankCode = String(proof.c);
    const accountNumber = String(proof.a);
    const accountName = String(proof.n);
    const bank = (await bankList()).find((b) => b.code === bankCode);
    if (!bank) throw unprocessable('BANK_UNKNOWN', 'Choose a bank from the list.');

    const fee = payoutFeeKobo(input.expectedKobo, feeCfg.tiers, feeCfg.flatOverrideKobo);
    const manual = settings.payoutApproval === 'manual';

    // The payee is made (or found) at Paystack BEFORE anything is recorded, so a Paystack outage leaves no half-made withdrawal.
    const saved = await repo.findAccount(biz.id, bankCode, accountNumber);
    let recipientCode = saved?.recipientCode ?? null;
    if (!recipientCode && !manual) {
      try {
        recipientCode = await (await paystackClient()).createRecipient({ name: accountName, accountNumber, bankCode });
      } catch (err) {
        throw err instanceof AppError ? err : paystackFailure(err);
      }
    }

    const made = await repo.createWithdrawal({
      businessId: biz.id, day: input.day, expectedKobo: input.expectedKobo, idempotencyKey: input.idempotencyKey, minKobo: settings.minWithdrawalKobo,
      feeKobo: fee, feePayer: settings.payoutFeePayer, bank: { code: bankCode, name: bank.name, accountNumber, accountName, recipientCode },
      reference: `qvx_wd_${randomUUID().replaceAll('-', '')}`, status: manual ? 'pending_approval' : 'processing', requestedBy: auth.userId,
    });
    if (!made.ok) {
      if (made.reason === 'nothing_to_withdraw') throw new AppError(409, 'NOTHING_TO_WITHDRAW', 'This day has nothing left to withdraw. It may already have been paid out.');
      if (made.reason === 'amount_changed') throw new AppError(409, 'AMOUNT_CHANGED', 'The amount for this day changed. Review it and try again.', { amountKobo: Number(made.detail ?? 0) });
      if (made.reason === 'below_minimum') throw unprocessable('BELOW_MINIMUM', `The minimum withdrawal is ${formatKobo(settings.minWithdrawalKobo)}.`);
      if (made.reason === 'balance_negative') throw unprocessable('BALANCE_NEGATIVE', 'A refund took back money you already withdrew. Withdrawals open again once new sales cover it.');
      throw unprocessable('FEE_TOO_HIGH', 'This amount is too small to cover the payout fee.');
    }

    if (!made.replay) {
      if (input.saveAccount) await repo.saveAccount(biz.id, { bankCode, bankName: bank.name, accountNumber, accountName, recipientCode });
      await auditRepository.record({
        actorId: actor.id, actorEmail: actor.email, action: 'wallet.withdrawal_create', entityType: 'withdrawal', entityId: made.id,
        details: { day: input.day, amountKobo: input.expectedKobo, feeKobo: fee, feePayer: settings.payoutFeePayer, bank: bank.name, account: maskAccount(accountNumber), approval: manual ? 'manual' : 'automatic' },
      });
      if (!manual) await this.startTransfer(made.id, log);
    }
    return { withdrawal: toSellerView((await repo.withdrawal(made.id))!), replay: made.replay };
  },

  // ------------------------------------------------------------------------------------ transfers
  /**
   * Asks Paystack to pay a `processing` withdrawal. Outcomes:
   *  - Paystack refuses for a reason that will not change (4xx, OTP needed, blocked): the withdrawal is reversed and the day is Withdrawable again.
   *  - Paystack accepted it, or we could not tell (timeout, 5xx, 429): it stays `processing`. The webhook or the reconcile job settles it.
   * The reference is ours and unique, so asking twice can never pay twice.
   */
  async startTransfer(id: string, log: FastifyBaseLogger): Promise<'processing' | 'success' | 'failed'> {
    const w = await repo.withdrawal(id);
    if (!w || w.status !== 'processing') return w?.status === 'success' ? 'success' : 'failed';
    try {
      const ps = await paystackClient();
      const recipient = w.recipientCode ?? (await ps.createRecipient({ name: w.accountName, accountNumber: w.accountNumber, bankCode: w.bankCode }));
      if (!w.recipientCode) await repo.setTransfer(id, null, recipient);
      const res = await ps.transfer({ amountKobo: w.payoutKobo, recipientCode: recipient, reference: w.reference, reason: `Quvex payout for ${w.saleDay}` });
      if (res.transferCode) await repo.setTransfer(id, res.transferCode, null);
      const s = res.status.toLowerCase();
      if (s === 'success') return (await repo.markSuccess(id, res.transferCode)) ? 'success' : 'processing';
      if (s === 'otp') {
        await repo.reverse(id, 'failed', 'Paystack asked for an OTP. Turn off transfer OTP in your Paystack settings.');
        return 'failed';
      }
      if (['failed', 'reversed', 'rejected', 'blocked', 'abandoned'].includes(s)) {
        await repo.reverse(id, 'failed', `Paystack could not complete the transfer (${s}).`);
        return 'failed';
      }
      return 'processing';
    } catch (err) {
      if (err instanceof PaystackError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        await repo.reverse(id, 'failed', err.message);
        return 'failed';
      }
      if (err instanceof AppError && err.code === 'PAYSTACK_NOT_CONFIGURED') {
        await repo.reverse(id, 'failed', 'Payments are not set up.');
        return 'failed';
      }
      log.error({ err, withdrawalId: id }, 'transfer start unclear, left processing for the reconcile job');
      return 'processing';
    }
  },

  /** Webhook: transfer.success, transfer.failed, transfer.reversed. Matches on our reference. Repeats do nothing. */
  async onTransferEvent(type: string, data: { reference?: string | undefined; transfer_code?: string | undefined; reason?: string | undefined }): Promise<'processed' | 'ignored'> {
    if (!data.reference) return 'ignored';
    const w = await repo.withdrawalByReference(data.reference);
    if (!w) return 'ignored';
    if (type === 'transfer.success') return (await repo.markSuccess(w.id, data.transfer_code ?? null)) ? 'processed' : 'ignored';
    if (type === 'transfer.failed') {
      if (w.status !== 'processing') return 'ignored';
      return (await repo.reverse(w.id, 'failed', data.reason ?? 'Paystack could not complete the transfer.')) ? 'processed' : 'ignored';
    }
    if (type === 'transfer.reversed') return (await repo.reverse(w.id, 'reversed', data.reason ?? 'Paystack sent the money back.')) ? 'processed' : 'ignored';
    return 'ignored';
  },

  /** Job: transfers still `processing` after a few minutes are checked with Paystack by reference. Returns how many it settled. */
  async reconcileTransfers(log: FastifyBaseLogger, minutes = 5): Promise<number> {
    const stale = await repo.staleProcessing(minutes);
    if (!stale.length) return 0;
    let ps;
    try {
      ps = await paystackClient();
    } catch {
      return 0;
    }
    let changed = 0;
    for (const w of stale) {
      try {
        const v = await ps.verifyTransfer(w.reference);
        const s = v.status.toLowerCase();
        if (s === 'success') changed += (await repo.markSuccess(w.id, v.transferCode)) ? 1 : 0;
        else if (['failed', 'reversed', 'rejected', 'blocked', 'abandoned'].includes(s)) changed += (await repo.reverse(w.id, s === 'reversed' ? 'reversed' : 'failed', `Paystack says the transfer ${s}.`)) ? 1 : 0;
      } catch (err) {
        if (err instanceof PaystackError && err.status === 404) {
          // Paystack never saw it: ask again with the same reference (safe, it cannot pay twice).
          await this.startTransfer(w.id, log);
          changed += 1;
        }
      }
    }
    return changed;
  },

  // ------------------------------------------------------------------------------------ fees
  async feePreview(auth: AuthContext, priceKobo: number) {
    const biz = businessOf(auth);
    const [s, current] = await Promise.all([settingsService.getAll(), repo.feeMode(biz.id)]);
    const mk = (mode: 'absorb' | 'pass') => {
      const t = orderTotals(priceKobo, mode, s.feePercentBps, s.feeFlatKobo);
      return { feeMode: mode, platformFeeKobo: t.platformFeeKobo, serviceFeeKobo: t.serviceFeeKobo, buyerPaysKobo: t.totalKobo, sellerNetKobo: t.sellerNetKobo };
    };
    return { current, absorb: mk('absorb'), pass: mk('pass') };
  },

  async setFeeMode(auth: AuthContext, feeMode: 'absorb' | 'pass') {
    const biz = businessOf(auth);
    await repo.setFeeMode(biz.id, feeMode);
    await auditRepository.record({ actorId: auth.userId, actorEmail: auth.email, action: 'wallet.fee_mode', entityType: 'business', entityId: biz.id, details: { feeMode } });
    return { feeMode };
  },
};

