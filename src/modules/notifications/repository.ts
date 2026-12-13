import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import type { Channel, DeliveryRow, NotificationView } from './types.js';

type Queryable = Pick<pg.Pool, 'query'>;

interface Row {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  read_at: Date | null;
  created_at: Date;
  cursor_value: string;
}

const view = (r: Row): NotificationView => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, link: r.link, read: r.read_at !== null, createdAt: r.created_at.toISOString() });

/** How long a claimed row is held by one worker. If the worker dies, the row becomes due again after this. */
const LEASE_MINUTES = 3;

export interface NewNotification {
  userId: string | null;
  kind: string;
  title: string;
  body: string;
  link?: string | null;
  data?: Record<string, unknown>;
  dedupeKey?: string | null;
  email?: boolean;
  push?: boolean;
  emailTo?: string | null;
}

export const notificationsRepository = {
  async list(userId: string, opts: { limit: number; unreadOnly: boolean; cursor: { t: string; id: string } | null }): Promise<{ rows: Array<NotificationView & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [userId];
    let cur = '';
    if (opts.cursor) {
      params.push(opts.cursor.t, opts.cursor.id);
      cur = 'and (created_at, id) < ($2::timestamptz, $3::uuid)';
    }
    params.push(opts.limit + 1);
    const { rows } = await db().query<Row>(
      `select id, kind, title, body, link, read_at, created_at, created_at::text as cursor_value
         from public.notifications where user_id = $1 and hidden_at is null ${opts.unreadOnly ? 'and read_at is null' : ''} ${cur}
        order by created_at desc, id desc limit $${params.length}`,
      params,
    );
    return { hasMore: rows.length > opts.limit, rows: rows.slice(0, opts.limit).map((r) => ({ ...view(r), cursorValue: r.cursor_value })) };
  },

  async unreadCount(userId: string): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select count(*)::int as n from public.notifications where user_id = $1 and read_at is null and hidden_at is null', [userId]);
    return rows[0]?.n ?? 0;
  },

  /** Marks some (or all) of MY notifications read. Someone else's ids simply match nothing. */
  async markRead(userId: string, ids: string[] | null): Promise<void> {
    await db().query('update public.notifications set read_at = now() where user_id = $1 and read_at is null and hidden_at is null and ($2::uuid[] is null or id = any($2::uuid[]))', [userId, ids]);
  },

  /**
   * "Delete" from my inbox: the row is hidden, not removed, so an email or push still waiting to go out is not lost. Someone else's id matches nothing.
   * Returns how many were hidden.
   */
  async hide(userId: string, id: string): Promise<number> {
    const r = await db().query('update public.notifications set hidden_at = now() where user_id = $1 and id = $2 and hidden_at is null', [userId, id]);
    return r.rowCount ?? 0;
  },
  /** Hides every notification of mine that I have read. */
  async hideRead(userId: string): Promise<number> {
    const r = await db().query('update public.notifications set hidden_at = now() where user_id = $1 and read_at is not null and hidden_at is null', [userId]);
    return r.rowCount ?? 0;
  },

  // ------------------------------------------------------------------------------------------- devices (legacy)
  // Push devices moved to Firestore (devices.ts). These stay for the old device_tokens table until it is dropped.
  /** A token belongs to whoever registered it last (a shared phone changes hands). */
  async registerDevice(userId: string, token: string, platform: string, userAgent: string | null): Promise<void> {
    await db().query(
      `insert into public.device_tokens (user_id, token, platform, user_agent) values ($1, $2, $3, $4)
       on conflict (token) do update set user_id = excluded.user_id, platform = excluded.platform, user_agent = excluded.user_agent, last_seen_at = now()`,
      [userId, token, platform, userAgent?.slice(0, 300) ?? null],
    );
  },
  async removeDevice(userId: string, token: string): Promise<void> {
    await db().query('delete from public.device_tokens where user_id = $1 and token = $2', [userId, token]);
  },
  async tokensOf(userId: string): Promise<string[]> {
    const { rows } = await db().query<{ token: string }>('select token from public.device_tokens where user_id = $1 order by last_seen_at desc limit 20', [userId]);
    return rows.map((r) => r.token);
  },
  async removeTokens(tokens: string[]): Promise<void> {
    if (tokens.length) await db().query('delete from public.device_tokens where token = any($1::text[])', [tokens]);
  },

  // ------------------------------------------------------------------------------------------- making
  /** For code that is not a database trigger (moderation takedowns). Same function the triggers use, so the same rules apply. */
  async queue(n: NewNotification, q: Queryable = db()): Promise<string | null> {
    const { rows } = await q.query<{ id: string | null }>('select public.queue_notification($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10) as id', [
      n.userId, n.kind, n.title, n.body, n.link ?? null, JSON.stringify(n.data ?? {}), n.dedupeKey ?? null, n.email ?? true, n.push ?? true, n.emailTo ?? null,
    ]);
    return rows[0]?.id ?? null;
  },

  // ------------------------------------------------------------------------------------------- delivery
  /**
   * Takes up to `limit` rows that have a channel due and leases them for a few minutes, so two workers never send the same one
   * and a crashed worker's rows come back by themselves. Reports which channels are due: a row whose email is waiting out a backoff
   * but whose push is due only gets the push.
   */
  async claimDue(limit: number): Promise<DeliveryRow[]> {
    const { rows } = await db().query<{
      id: string; user_id: string | null; kind: string; title: string; body: string; link: string | null; data: Record<string, unknown>;
      to_email: string | null; email_due: boolean; push_due: boolean; email_attempts: number; push_attempts: number;
    }>(
      `with due as (
         select n.id, (n.email_status = 'pending' and n.email_next_at <= now()) as email_due, (n.push_status = 'pending' and n.push_next_at <= now()) as push_due
           from public.notifications n
          where (n.email_status = 'pending' and n.email_next_at <= now()) or (n.push_status = 'pending' and n.push_next_at <= now())
          order by n.created_at, n.id limit $1 for update skip locked)
       update public.notifications n
          set email_next_at = case when due.email_due then now() + make_interval(mins => $2::int) else n.email_next_at end,
              push_next_at  = case when due.push_due  then now() + make_interval(mins => $2::int) else n.push_next_at end
         from due
        where n.id = due.id
       returning n.id, n.user_id, n.kind, n.title, n.body, n.link, n.data, due.email_due, due.push_due, n.email_attempts, n.push_attempts,
                 coalesce(n.email::text, (select p.email::text from public.profiles p where p.id = n.user_id)) as to_email`,
      [limit, LEASE_MINUTES],
    );
    return rows.map((r) => ({
      id: r.id, userId: r.user_id, kind: r.kind, title: r.title, body: r.body, link: r.link, data: r.data, toEmail: r.to_email,
      emailDue: r.email_due, pushDue: r.push_due, emailAttempts: r.email_attempts, pushAttempts: r.push_attempts,
    }));
  },

  /** Records what happened to one channel. A retry waits `delaySeconds` (growing with each attempt); out of attempts or a permanent error = failed. */
  async finish(id: string, channel: Channel, result: { status: 'sent' | 'skipped' | 'failed'; error?: string | undefined; retryInSeconds?: number | undefined }): Promise<void> {
    const c = channel === 'email' ? { s: 'email_status', a: 'email_attempts', n: 'email_next_at', e: 'email_error', t: 'email_sent_at' } : { s: 'push_status', a: 'push_attempts', n: 'push_next_at', e: 'push_error', t: 'push_sent_at' };
    if (result.retryInSeconds !== undefined) {
      await db().query(`update public.notifications set ${c.a} = ${c.a} + 1, ${c.n} = now() + make_interval(secs => $2::int), ${c.e} = $3 where id = $1`, [id, result.retryInSeconds, result.error?.slice(0, 300) ?? null]);
      return;
    }
    await db().query(
      `update public.notifications set ${c.s} = $2, ${c.a} = ${c.a} + $3::int, ${c.e} = $4, ${c.t} = case when $2 = 'sent' then now() else ${c.t} end where id = $1`,
      [id, result.status, result.status === 'skipped' ? 0 : 1, result.error?.slice(0, 300) ?? null],
    );
  },

  async queueLowStock(limit = 50): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.notify_low_stock($1) as n', [limit]);
    return rows[0]?.n ?? 0;
  },
  async purge(days = 90): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.purge_notifications($1, 1000) as n', [days]);
    return rows[0]?.n ?? 0;
  },
};
