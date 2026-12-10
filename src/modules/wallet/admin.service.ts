import type { FastifyBaseLogger } from 'fastify';
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { checkTiers } from '../../lib/payout-fee.js';
import { PaystackError } from '../../providers/paystack/index.js';
import { auditRepository } from '../audit/repository.js';
import { paystackConfigService, paystackFactory } from '../payments/paystack.service.js';
import { walletAdminRepository as admin } from './admin.repository.js';
import type { NewFreeze } from './admin.repository.js';
import { pinRepository } from './pin.repository.js';
import { walletRepository as repo } from './repository.js';
import { toAdminView, walletService } from './service.js';
import type { Actor, WithdrawalStatus } from './types.js';

export const walletAdminService = {
  async summary() {
    const base = await admin.summary();
    let paystackBalanceKobo: number | null = null;
    try {
      const secret = await paystackConfigService.getSecretKey();
      if (secret) paystackBalanceKobo = await paystackFactory.create(secret).balance();
    } catch {
      paystackBalanceKobo = null; // the tiles still load when Paystack is slow or the key is not set
    }
    return { ...base, paystackBalanceKobo };
  },

  async withdrawals(status: string, limit: number, cursor: string | undefined) {
    const statuses: WithdrawalStatus[] | undefined = status === 'open' ? ['pending_approval', 'processing'] : [status as WithdrawalStatus];
    const { rows, nextCursor } = await repo.listWithdrawals({ statuses }, limit, cursor);
    return { items: rows.map(toAdminView), nextCursor };
  },

  /** Manual approval: moves the request to `processing` once (two admins cannot both approve), then starts the transfer. */
  async approve(id: string, actor: Actor, log: FastifyBaseLogger) {
    const w = await repo.withdrawal(id);
    if (!w) throw notFound('Withdrawal not found');
    if (w.status !== 'pending_approval') throw conflict('This withdrawal is not waiting for approval.');
    const secret = await paystackConfigService.getSecretKey();
    if (!secret) throw new AppError(503, 'PAYSTACK_NOT_CONFIGURED', 'Save your Paystack keys before approving payouts.');
    if (!(await repo.approve(id, actor.id))) throw conflict('Someone else just decided this withdrawal.');
    await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'payout.approve', entityType: 'withdrawal', entityId: id, details: { payoutKobo: w.payoutKobo, store: w.storeName } });
    await walletService.startTransfer(id, log);
    return toAdminView((await repo.withdrawal(id))!);
  },

  async reject(id: string, actor: Actor, reason: string) {
    const w = await repo.withdrawal(id);
    if (!w) throw notFound('Withdrawal not found');
    if (!(await repo.reverse(id, 'rejected', reason))) throw conflict('This withdrawal is no longer waiting for approval.');
    await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'payout.reject', entityType: 'withdrawal', entityId: id, details: { reason, store: w.storeName } });
    return toAdminView((await repo.withdrawal(id))!);
  },

  async ledger(q: { kind?: string | undefined; businessId?: string | undefined }, limit: number, cursor: string | undefined) {
    return admin.ledger(q, limit, cursor);
  },

  // ---------------------------------------------------------------------------------- freezes
  async freezes(state: 'active' | 'lifted' | 'all') {
    return { items: await admin.listFreezes(state) };
  },

  async freeze(input: NewFreeze, actor: Actor) {
    const f = await admin.createFreeze(input, actor);
    if (!f) throw notFound('That seller does not exist');
    return f;
  },

  async lift(id: string, reason: string | undefined, actor: Actor) {
    if (!(await admin.lift(id, reason ?? null, actor))) throw conflict('This freeze is already lifted or does not exist.');
    return (await admin.freeze(id))!;
  },

  // ---------------------------------------------------------------------------------- fee table
  async feeConfig() {
    return repo.feeConfig();
  },

  async saveFeeConfig(cfg: { tiers: Array<{ minKobo: number; maxKobo: number | null; feeKobo: number }>; flatOverrideKobo: number | null }, actor: Actor) {
    const problem = checkTiers(cfg.tiers);
    if (problem) throw unprocessable('FEE_TIERS_INVALID', problem);
    await repo.saveFeeConfig({ tiers: [...cfg.tiers].sort((a, b) => a.minKobo - b.minKobo), flatOverrideKobo: cfg.flatOverrideKobo }, actor);
    return repo.feeConfig();
  },

  // ---------------------------------------------------------------------------------- security questions and PIN locks
  async questions() {
    return { questions: await pinRepository.allQuestions() };
  },

  async addQuestion(question: string, actor: Actor) {
    try {
      await pinRepository.addQuestion(question, actor);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('That question already exists.');
      throw err;
    }
    return this.questions();
  },

  async patchQuestion(id: string, patch: { question?: string | undefined; active?: boolean | undefined; sortOrder?: number | undefined }, actor: Actor) {
    try {
      if (!(await pinRepository.patchQuestion(id, patch, actor))) throw notFound('Question not found');
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('That question already exists.');
      throw err;
    }
    return this.questions();
  },

  async sellers(q: string) {
    return { items: await pinRepository.searchSellers(q) };
  },

  async unlockPin(businessId: string, reason: string, actor: Actor) {
    if (!reason.trim()) throw badRequest('A reason is required');
    await pinRepository.unlock(businessId, actor, reason);
  },
};

export { PaystackError };
