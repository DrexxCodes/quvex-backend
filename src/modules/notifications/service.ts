import type { FastifyBaseLogger } from 'fastify';
import { push, PushError } from '../../providers/fcm/index.js';
import { mailer, MailError } from '../../providers/ses/index.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { notificationsRepository as repo } from './repository.js';
import { renderEmail } from './templates.js';
import type { Channel, DeliveryRow, NotificationView, Outcome } from './types.js';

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
  async registerDevice(userId: string, token: string, platform: string, userAgent: string | null) {
    await repo.registerDevice(userId, token, platform, userAgent);
    return { ok: true as const };
  },
  async removeDevice(userId: string, token: string) {
    await repo.removeDevice(userId, token);
    return { ok: true as const };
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
    const tokens = await repo.tokensOf(row.userId);
    if (!tokens.length) return { status: 'skipped', note: 'no devices' };
    try {
      const out = await push.send(tokens, { title: row.title, body: row.body, link: row.link, tag: row.kind });
      await repo.removeTokens(out.dead);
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
