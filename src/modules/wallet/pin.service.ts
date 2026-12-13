import { randomBytes } from 'node:crypto';
import { config } from '../../config/index.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { hashSecret, normalizeAnswer, sha256Hex, verifySecret } from '../../lib/hash.js';
import { secretsUnavailable } from '../../lib/crypto.js';
import { auditRepository } from '../audit/repository.js';
import { notificationsRepository } from '../notifications/repository.js';
import { settingsService } from '../settings/service.js';
import { pinRepository as repo } from './pin.repository.js';
import type { Scope } from './pin.repository.js';
import type { Actor } from './types.js';

/** 3 wrong tries in a row lock payouts (PRD 5.8.2). How long the lock lasts is an admin setting. */
export const MAX_FAILURES = 3;
export const RESET_LINK_MINUTES = 30;

const pepper = (): string => {
  if (!config.SECRET_ENCRYPTION_KEY) throw secretsUnavailable();
  return config.SECRET_ENCRYPTION_KEY;
};

/** PINs like 0000 or 1234 are refused: they are the first things anyone tries. */
export function weakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const digits = [...pin].map(Number);
  const step = digits[1]! - digits[0]!;
  return Math.abs(step) === 1 && digits.every((d, i) => i === 0 || d - digits[i - 1]! === step);
}

const locked = (until: Date, what: 'PIN_LOCKED' | 'RESET_LOCKED') =>
  new AppError(423, what, what === 'PIN_LOCKED' ? 'Too many wrong PINs. Withdrawals are locked for now.' : 'Too many wrong answers. Resetting your PIN is locked for now.', { lockedUntil: until.toISOString() });

/** Counts a wrong entry on the server, audits it, and throws the right error (locked once the limit is reached). */
async function fail(businessId: string, scope: Scope, actor: Actor, what: 'PIN_INCORRECT' | 'ANSWERS_INCORRECT'): Promise<never> {
  const { pinLockoutMinutes } = await settingsService.getAll();
  const state = await repo.recordFailure(businessId, scope, MAX_FAILURES, pinLockoutMinutes);
  await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: scope === 'pin' ? 'wallet.pin_failed' : 'wallet.reset_failed', entityType: 'business', entityId: businessId, details: { failures: state.failures } });
  if (state.lockedUntil) {
    await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: scope === 'pin' ? 'wallet.pin_locked' : 'wallet.reset_locked', entityType: 'business', entityId: businessId, details: { until: state.lockedUntil.toISOString(), minutes: pinLockoutMinutes } });
    throw locked(state.lockedUntil, scope === 'pin' ? 'PIN_LOCKED' : 'RESET_LOCKED');
  }
  throw unprocessable(what, what === 'PIN_INCORRECT' ? 'That PIN is not right.' : 'Those answers do not match.', { attemptsLeft: Math.max(0, MAX_FAILURES - state.failures) });
}

export const pinService = {
  async status(businessId: string) {
    const [pin, mine, pinLock, resetLock] = await Promise.all([repo.pin(businessId), repo.questionsOf(businessId), repo.lock(businessId, 'pin'), repo.lock(businessId, 'reset')]);
    return {
      pinSet: Boolean(pin), pinLength: pin?.length ?? null, questionsSet: mine.length === 3,
      pinLockedUntil: pinLock.lockedUntil?.toISOString() ?? null, resetLockedUntil: resetLock.lockedUntil?.toISOString() ?? null,
      myQuestions: mine.map((q) => ({ id: q.id, question: q.question })),
    };
  },

  async setup(businessId: string, actor: Actor, input: { pin: string; questions: Array<{ questionId: string; answer: string }> }): Promise<void> {
    const key = pepper();
    if (weakPin(input.pin)) throw unprocessable('PIN_TOO_WEAK', 'Choose a PIN that is not repeated digits or a simple run like 1234.');
    const ids = input.questions.map((q) => q.questionId);
    if ((await repo.activeQuestionIds(ids)).length !== 3) throw unprocessable('QUESTION_INVALID', 'Pick 3 questions from the list.');
    const answers = await Promise.all(input.questions.map(async (q) => ({ questionId: q.questionId, answerHash: await hashSecret(normalizeAnswer(q.answer), key) })));
    const ok = await repo.setup(businessId, await hashSecret(input.pin, key), input.pin.length as 4 | 6, answers, actor);
    if (!ok) throw conflict('You already have a PIN. Change it from the security menu.');
  },

  /**
   * Checks a PIN against the stored hash. Refuses while locked, counts a wrong entry, and locks on the third in a row. A correct entry resets
   * the run. Used by the withdrawal confirmation and by "change PIN".
   */
  async verify(businessId: string, actor: Actor, pin: string): Promise<void> {
    const key = pepper();
    const stored = await repo.pin(businessId);
    if (!stored) throw unprocessable('PIN_NOT_SET', 'Set up your transaction PIN first.');
    const lock = await repo.lock(businessId, 'pin');
    if (lock.lockedUntil) throw locked(lock.lockedUntil, 'PIN_LOCKED');
    if (!(await verifySecret(pin, stored.hash, key))) return fail(businessId, 'pin', actor, 'PIN_INCORRECT');
    await repo.clearFailures(businessId, 'pin');
  },

  async change(businessId: string, actor: Actor, oldPin: string, newPin: string): Promise<void> {
    if (weakPin(newPin)) throw unprocessable('PIN_TOO_WEAK', 'Choose a PIN that is not repeated digits or a simple run like 1234.');
    await this.verify(businessId, actor, oldPin);
    await repo.changePin(businessId, await hashSecret(newPin, pepper()), newPin.length as 4 | 6, 'wallet.pin_change', actor);
  },

  /**
   * Forgot PIN, step one: all three security answers must match, then a one-time link arrives as a NOTIFICATION (in the app list and as a push to the
   * seller's devices), not as an email (step two). Only the newest link works and older reset notifications are hidden.
   * Wrong answers have their own counter; 3 in a row block this flow for the lockout period.
   */
  async requestReset(businessId: string, actor: Actor, answers: Array<{ questionId: string; answer: string }>): Promise<void> {
    const key = pepper();
    const mine = await repo.questionsOf(businessId);
    if (mine.length !== 3) throw unprocessable('SECURITY_NOT_SET', 'No security questions are set up for this store.');
    const lock = await repo.lock(businessId, 'reset');
    if (lock.lockedUntil) throw locked(lock.lockedUntil, 'RESET_LOCKED');

    const given = new Map(answers.map((a) => [a.questionId, a.answer]));
    let all = given.size === 3;
    // check every answer, whatever the earlier ones were, so timing does not say which one was wrong
    for (const q of mine) {
      const a = given.get(q.id);
      const ok = a !== undefined && (await verifySecret(normalizeAnswer(a), q.answerHash, key));
      all = all && ok;
    }
    if (!all) return fail(businessId, 'reset', actor, 'ANSWERS_INCORRECT');
    await repo.clearFailures(businessId, 'reset');

    const token = randomBytes(32).toString('base64url');
    await repo.createResetToken(businessId, sha256Hex(token), RESET_LINK_MINUTES);
    await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'wallet.reset_requested', entityType: 'business', entityId: businessId });
    await repo.hideResetNotifications(actor.id); // only the newest link is shown
    await notificationsRepository.queue({
      userId: actor.id,
      kind: 'pin_reset',
      title: 'Reset your transaction PIN',
      body: `Open this to choose a new PIN. It works once and expires in ${RESET_LINK_MINUTES} minutes. If you did not ask for it, ignore it: your PIN has not changed.`,
      link: `/dashboard/wallet/reset-pin?token=${token}`,
      data: { purpose: 'pin_reset' },
      email: false, // the link is never emailed
      push: true,
    });
  },

  /**
   * Step two: the link (one use, 30 minutes) lets the seller set a new PIN. An active lockout is NOT cleared by a reset.
   * The link only works for the store of the signed-in seller who opens it.
   */
  async confirmReset(businessId: string, token: string, newPin: string): Promise<void> {
    if (weakPin(newPin)) throw unprocessable('PIN_TOO_WEAK', 'Choose a PIN that is not repeated digits or a simple run like 1234.');
    const key = pepper();
    const owner = await repo.owner(businessId);
    if (!owner) throw notFound('Store not found');
    if (!(await repo.consumeResetToken(sha256Hex(token), businessId))) throw unprocessable('RESET_LINK_INVALID', 'This reset link is invalid or has expired. Start again from "Forgot PIN".');
    await repo.changePin(businessId, await hashSecret(newPin, key), newPin.length as 4 | 6, 'wallet.pin_reset', { id: owner.id, email: owner.email });
    await repo.hideResetNotifications(owner.id); // the link is spent: take it (and its token) out of the list
  },
};
