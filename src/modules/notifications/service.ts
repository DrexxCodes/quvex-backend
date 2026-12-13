import type { FastifyBaseLogger } from 'fastify';
import { randomUUID } from 'node:crypto';
import { firebaseApp, push, PushError } from '../../providers/fcm/index.js';
import { config } from '../../config/index.js';
import { AppError, badRequest, notFound } from '../../lib/errors.js';
import { firestore } from '../../providers/firestore/index.js';
import type { AuthContext } from '../auth/types.js';
import { broadcastRepository } from './broadcast.repository.js';
import { deviceRole, deviceStore } from './devices.js';
import type { AudienceGroup, DeviceOwner } from './devices.js';
import { mailer, MailError } from '../../providers/ses/index.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { notificationsRepository as repo } from './repository.js';
import { renderEmail } from './templates.js';
import type { BroadcastView, Channel, DeliveryRow, NotificationView, Outcome } from './types.js';

/** Wait before attempt n+1, after attempt n failed: 1m, 5m, 15m, 1h, 3h. */
export const BACKOFF_SECONDS = [60, 300, 900, 3600, 10_800] as const;
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;

/** Turns an outcome into what is written back: done, retry later, or given up. */
export function settle(outcome: Outcome, attemptsSoFar: number): { status: 'sent' | 'skipped' | 'failed'; error?: string; retryInSeconds?: number } {
  if (outcome.status === 'sent') return { status: 'sent' };
  if (outcome.status === 'skipped') return { status: 'skipped', ...(outcome.note ? { error: outcome.note } : {}) };
  const next = attemptsSoFar + 1;
  if (!outcome.transient || next >= MAX_ATTEMPTS) return { status: 'failed', error: outcome.error };
  return { status: 'failed', error: outcome.error, retryInSeconds: BACKOFF_SECONDS[attemptsSoFar] ?? BACKOFF_SECONDS.at(-1)! };
}

/** An active admin holding at least one scope (a super admin holds all of them). */
export const isStaff = (auth: AuthContext): boolean => auth.role === 'admin' && auth.admin?.active === true && (auth.admin.isSuper || auth.admin.scopes.length > 0);

export const ownerOf = (auth: AuthContext): DeviceOwner => ({ userId: auth.userId, email: auth.email, role: deviceRole(auth.role), isStaff: isStaff(auth), sessionId: auth.sessionId ?? null });

export const notificationsService = {
  async list(userId: string, q: { limit: number; cursor?: string | undefined; unread: boolean }): Promise<{ items: NotificationView[]; nextCursor: string | null; unread: number }> {
    const { rows, hasMore } = await repo.list(userId, { limit: q.limit, unreadOnly: q.unread, cursor: q.cursor ? decodeKeyset(q.cursor) : null });
    const last = rows.at(-1);
    return {
      items: rows.map(({ cursorValue: _c, ...v }) => v),
      nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null,
      unread: await repo.unreadCount(userId),
    };
  },
  unread: async (userId: string) => ({ unread: await repo.unreadCount(userId) }),
  async markRead(userId: string, body: { ids?: string[] | undefined; all?: true | undefined }) {
    await repo.markRead(userId, body.all ? null : (body.ids ?? []));
    return { ok: true as const };
  },
  /** Delete one of mine from my list (hidden, so a mail or push still on its way is not lost). */
  async remove(userId: string, id: string) {
    if ((await repo.hide(userId, id)) === 0) throw notFound('Notification not found');
    return { ok: true as const, removed: 1 };
  },
  /** Delete every notification of mine that I have read. */
  async removeRead(userId: string) {
    return { ok: true as const, removed: await repo.hideRead(userId) };
  },

  /** Notifications switched on for this device: its token, the person's email and role go to Firestore (at most 5 devices per person). */
  async registerDevice(auth: AuthContext, token: string, platform: string, userAgent: string | null, log?: FastifyBaseLogger) {
    try {
      await deviceStore.register(ownerOf(auth), token, platform, userAgent);
    } catch (err) {
      if (err instanceof PushError) throw new AppError(503, 'PUSH_UNAVAILABLE', 'Push notifications are not set up on the server');
      throw err;
    }
    // The answer goes back now. Keeping the person to 5 devices happens afterwards, in the background, and never fails the request.
    void deviceStore.pruneOldest(auth.userId).catch((err: unknown) => log?.warn({ err, userId: auth.userId }, 'could not trim devices'));
    return { ok: true as const };
  },
  /** Notifications switched off (or signed out): the record is deleted. */
  async removeDevice(userId: string, token: string) {
    try {
      await deviceStore.remove(userId, token);
    } catch (err) {
      if (!(err instanceof PushError)) throw err; // nothing stored when Firebase is not configured
    }
    return { ok: true as const };
  },

  // ------------------------------------------------------------------------------------------- admin messages
  /**
   * An admin writes to one person or to a group. The message is saved and put in each person's list in one transaction; then it is pushed to
   * every device of the audience found in Firestore (one read per device, 500 per FCM call). A push that fails never undoes the saved message:
   * the failure is stored on the history row and returned, so the admin sees it.
   */
  async send(
    admin: { id: string; email: string | null },
    input: { target: { type: 'user'; email: string } | { type: 'group'; group: AudienceGroup }; title: string; body: string; link?: string | undefined; inApp: boolean },
    log?: FastifyBaseLogger,
  ) {
    const user = input.target.type === 'user' ? await broadcastRepository.findUserByEmail(input.target.email) : null;
    if (input.target.type === 'user' && !user) throw notFound('No account has that email address');
    const id = randomUUID();
    const link = input.link ?? null;
    const recipients = await broadcastRepository.create({
      id, sentBy: admin, title: input.title, body: input.body, link, inApp: input.inApp,
      target: user ? { type: 'user', user } : { type: 'group', group: (input.target as { group: AudienceGroup }).group },
    });
    if (recipients === 0) throw badRequest('Nobody is in that group yet');

    let devices = 0;
    let sent = 0;
    let error: string | null = null;
    const message = { title: input.title, body: input.body, link, tag: `admin-${id}` };
    const deliver = async (tokens: string[]) => {
      devices += tokens.length;
      try {
        const out = await push.send(tokens, message);
        sent += out.sent;
        await deviceStore.removeTokens(out.dead);
      } catch (err) {
        error = (err as Error).message;
        log?.warn({ err, broadcastId: id }, 'admin push failed');
      }
    };
    try {
      if (user) {
        const tokens = await deviceStore.tokensOf(user.id);
        if (tokens.length) await deliver(tokens);
      } else {
        await deviceStore.eachBatch((input.target as { group: AudienceGroup }).group, deliver);
      }
    } catch (err) {
      error = err instanceof PushError && err.message.includes('not configured') ? 'Push is not configured on the server' : (err as Error).message;
    }
    await broadcastRepository.recordPush(id, { devices, sent, error });
    return { id, recipients, pushDevices: devices, pushSent: sent, pushError: error };
  },

  async sent(q: { limit: number; cursor?: string | undefined }): Promise<{ items: BroadcastView[]; nextCursor: string | null }> {
    const { rows, hasMore } = await broadcastRepository.list(q.limit, q.cursor ? decodeKeyset(q.cursor) : null);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...v }) => v), nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null };
  },

  /** Is push wired up? The first thing to look at when notifications do not arrive. */
  async status() {
    const configured = firebaseApp() !== null;
    if (!configured) return { configured, projectId: null, firestore: 'Firebase credentials are not set on the server', devices: null };
    try {
      const db = firestore()!;
      return { configured, projectId: config.FIREBASE_PROJECT_ID ?? null, firestore: 'ok', devices: await deviceStore.counts(db.collection('pushDevices')) };
    } catch (err) {
      return { configured, projectId: config.FIREBASE_PROJECT_ID ?? null, firestore: `Could not reach Firestore: ${(err as Error).message.slice(0, 200)}`, devices: null };
    }
  },

  // ------------------------------------------------------------------------------------------- delivery
  async sendEmail(row: DeliveryRow, log: FastifyBaseLogger): Promise<Outcome> {
    if (!row.toEmail) return { status: 'skipped', note: 'no email address' };
    try {
      await mailer.send({ to: row.toEmail, ...renderEmail(row) }, log);
      return { status: 'sent' };
    } catch (err) {
      const transient = err instanceof MailError ? err.transient : true;
      return { status: 'retry', transient, error: (err as Error).message };
    }
  },

  async sendPush(row: DeliveryRow): Promise<Outcome> {
    if (!row.userId) return { status: 'skipped', note: 'guest' };
    try {
      const tokens = await deviceStore.tokensOf(row.userId);
      if (!tokens.length) return { status: 'skipped', note: 'no devices' };
      const out = await push.send(tokens, { title: row.title, body: row.body, link: row.link, tag: row.kind });
      await deviceStore.removeTokens(out.dead);
      return out.sent > 0 ? { status: 'sent' } : { status: 'skipped', note: 'no live devices' };
    } catch (err) {
      if (err instanceof PushError && !err.transient && err.message.includes('not configured')) return { status: 'skipped', note: 'push not configured' };
      return { status: 'retry', transient: err instanceof PushError ? err.transient : true, error: (err as Error).message };
    }
  },

  /** One pass of the outbox. Returns how many channel sends were attempted. */
  async dispatch(log: FastifyBaseLogger, limit = 50): Promise<number> {
    const rows = await repo.claimDue(limit);
    let n = 0;
    for (const row of rows) {
      const run = async (channel: Channel, attempts: number, send: () => Promise<Outcome>) => {
        let outcome: Outcome;
        try {
          outcome = await send();
        } catch (err) {
          outcome = { status: 'retry', transient: true, error: (err as Error).message };
        }
        await repo.finish(row.id, channel, settle(outcome, attempts));
        n += 1;
      };
      if (row.emailDue) await run('email', row.emailAttempts, () => this.sendEmail(row, log));
      if (row.pushDue) await run('push', row.pushAttempts, () => this.sendPush(row));
    }
    return n;
  },
};
