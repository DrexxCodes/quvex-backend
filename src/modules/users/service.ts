import type { FastifyBaseLogger } from 'fastify';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { mailer } from '../../providers/ses/index.js';
import { PushError } from '../../providers/fcm/index.js';
import { supabaseAdmin } from '../../providers/supabase/index.js';
import type { AuthContext } from '../auth/types.js';
import { deviceStore } from '../notifications/devices.js';
import { renderEmail } from '../notifications/templates.js';
import { usersRepository as repo } from './repository.js';
import type { Target } from './repository.js';
import type { UserDetail, WithdrawalPage } from './types.js';

/** Supabase has no "ban forever"; a hundred years is the same thing. */
const BAN_FOREVER = '876000h';

const actor = (a: AuthContext) => ({ id: a.userId, email: a.email ?? null });

/**
 * Who may be switched off, on or sent a reset by whom: nobody does it to themselves, a super admin is never touched from here,
 * and only a super admin may act on another admin.
 */
export function assertMayManage(by: AuthContext, target: Target): void {
  if (target.id === by.userId) throw forbidden('You cannot do this to your own account');
  if (target.role === 'admin' && target.isSuper) throw forbidden('A super admin account cannot be changed here');
  if (target.role === 'admin' && !by.admin?.isSuper) throw forbidden('Only a super admin can do this to another admin');
}

async function mustFind(id: string): Promise<Target> {
  const t = await repo.target(id);
  if (!t) throw notFound('User not found');
  return t;
}

export const usersService = {
  /** Everything about one person, found by email. */
  async lookup(email: string): Promise<UserDetail> {
    const profile = await repo.profileByEmail(email);
    if (!profile) throw notFound('No account has that email address');
    const [referral, store, withdrawals, devices] = await Promise.all([
      repo.referral(profile.id),
      repo.store(profile.id),
      this.withdrawals(profile.id, { limit: 10 }),
      deviceStore.listOf(profile.id).catch((err: unknown) => {
        if (err instanceof PushError) return null; // Firebase is not set up on this server
        throw err;
      }),
    ]);
    return { profile, referral, store, withdrawals, devices };
  },

  async withdrawals(userId: string, q: { limit: number; cursor?: string | undefined }): Promise<WithdrawalPage> {
    const { rows, hasMore } = await repo.withdrawals(userId, q.limit, q.cursor ? decodeKeyset(q.cursor) : null);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...w }) => w), nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null };
  },

  /**
   * Switch an account off. The database flag takes effect on the person's very next request; the Supabase ban stops new sign-ins and token refreshes;
   * their push devices are removed so nothing more is sent to them. If the ban call fails the account is still off (reported as signInBlocked: false).
   */
  async disable(by: AuthContext, id: string, reason: string, log?: FastifyBaseLogger) {
    const target = await mustFind(id);
    assertMayManage(by, target);
    if (target.disabledAt) throw conflict('This account is already switched off');
    await repo.setDisabled(target, actor(by), reason);
    let signInBlocked = true;
    const { error } = await supabaseAdmin().auth.admin.updateUserById(id, { ban_duration: BAN_FOREVER });
    if (error) {
      signInBlocked = false;
      log?.error({ err: error, userId: id }, 'could not block sign-in for a disabled account');
    }
    await deviceStore.removeAllOf(id).catch((err: unknown) => {
      if (!(err instanceof PushError)) log?.warn({ err, userId: id }, 'could not remove devices of a disabled account');
    });
    return { ok: true as const, disabledAt: new Date().toISOString(), signInBlocked };
  },

  async enable(by: AuthContext, id: string, log?: FastifyBaseLogger) {
    const target = await mustFind(id);
    assertMayManage(by, target);
    if (!target.disabledAt) throw conflict('This account is not switched off');
    await repo.setDisabled(target, actor(by), null);
    const { error } = await supabaseAdmin().auth.admin.updateUserById(id, { ban_duration: 'none' });
    if (error) {
      log?.error({ err: error, userId: id }, 'could not lift the sign-in block');
      throw badRequest('The account was switched on, but the sign-in block could not be lifted. Try again.');
    }
    return { ok: true as const, disabledAt: null, signInBlocked: false };
  },

  /**
   * Email the person a password reset link. The link is made here and goes only to their inbox: the admin never sees it, and it is not in the answer.
   * It lands on /auth/confirm, which swaps the one-time token for a session and sends them to the reset page.
   */
  async passwordReset(by: AuthContext, id: string, log: FastifyBaseLogger) {
    const target = await mustFind(id);
    assertMayManage(by, target);
    if (target.disabledAt) throw conflict('Switch the account on before sending a reset');
    const { data, error } = await supabaseAdmin().auth.admin.generateLink({ type: 'recovery', email: target.email });
    const token = data?.properties?.hashed_token;
    if (error || !token) {
      log.error({ err: error, userId: id }, 'could not make a reset link');
      throw badRequest('Could not make a reset link. Try again in a moment.');
    }
    const link = `/auth/confirm?${new URLSearchParams({ token_hash: token, type: 'recovery', next: '/reset-password' })}`;
    const mail = renderEmail({
      id: '', userId: target.id, kind: 'password_reset', title: 'Reset your Quvex password',
      body: 'A Quvex admin sent you a link to choose a new password. It works once and expires soon. If you did not expect this, you can ignore this email.',
      link, data: {}, toEmail: target.email, emailDue: true, pushDue: false, emailAttempts: 0, pushAttempts: 0,
    });
    await mailer.send({ to: target.email, subject: mail.subject, text: mail.text, html: mail.html }, log);
    await repo.recordReset(target, actor(by));
    return { ok: true as const };
  },
};
