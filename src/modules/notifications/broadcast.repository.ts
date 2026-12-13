import type pg from 'pg';
import { auditRepository } from '../audit/repository.js';
import { db } from '../../providers/supabase/index.js';
import type { Keyset } from '../../lib/keyset.js';
import type { AudienceGroup } from './devices.js';
import type { BroadcastView } from './types.js';

/** Who is in each group, as a SQL condition on `public.profiles p`. Fixed text, never built from request data. */
export const GROUP_SQL: Record<AudienceGroup, string> = {
  buyers: "p.role = 'user'",
  sellers: "p.role = 'seller'",
  // an active admin who holds at least one scope (a super admin holds all of them)
  staff: "p.role = 'admin' and exists (select 1 from public.admin_members m where m.user_id = p.id and m.active and (m.is_super or exists (select 1 from public.admin_scopes s where s.user_id = m.user_id)))",
  all: 'true',
};

export interface Recipient {
  id: string;
  email: string;
}

export interface NewBroadcast {
  id: string;
  sentBy: { id: string; email: string | null };
  target: { type: 'user'; user: Recipient } | { type: 'group'; group: AudienceGroup };
  title: string;
  body: string;
  link: string | null;
  inApp: boolean;
}

async function inTransaction<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db().connect();
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

interface Row {
  id: string; audience: BroadcastView['audience']; target_email: string | null; title: string; body: string; link: string | null; in_app: boolean;
  recipients: number; push_devices: number; push_sent: number; push_error: string | null; sent_by_email: string | null; created_at: Date; cursor_value: string;
}

export const broadcastRepository = {
  async findUserByEmail(email: string): Promise<Recipient | null> {
    const { rows } = await db().query<{ id: string; email: string }>('select id, email::text as email from public.profiles where email = $1', [email]);
    return rows[0] ?? null;
  },

  /**
   * Saves the message, puts it in each recipient's notification list (when asked) and writes the audit row: all in one transaction.
   * The list rows are made by one INSERT ... SELECT. They are marked as already handled for email and push, because the push goes straight
   * to the devices in Firestore and an admin message is never emailed. Returns how many people are in the audience.
   */
  async create(n: NewBroadcast): Promise<number> {
    return inTransaction(async (c) => {
      const user = n.target.type === 'user' ? n.target.user : null;
      const cond = n.target.type === 'user' ? 'p.id = $1::uuid' : GROUP_SQL[n.target.group];
      const { rows } = await c.query<{ n: number }>(`select count(*)::int as n from public.profiles p where ${cond}`, user ? [user.id] : []);
      const recipients = rows[0]?.n ?? 0;

      if (n.inApp && recipients > 0) {
        // $1..$4 are the message; a single person is $5
        const insertCond = user ? 'p.id = $5::uuid' : cond;
        await c.query(
          `insert into public.notifications (user_id, kind, title, body, link, data, email_status, push_status)
           select p.id, 'admin_message', $1, $2, $3, jsonb_build_object('broadcastId', $4::text), 'skipped', 'skipped'
             from public.profiles p where ${insertCond}`,
          user ? [n.title, n.body, n.link, n.id, user.id] : [n.title, n.body, n.link, n.id],
        );
      }

      await c.query(
        `insert into public.admin_broadcasts (id, sent_by, sent_by_email, audience, target_user_id, target_email, title, body, link, in_app, recipients)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [n.id, n.sentBy.id, n.sentBy.email, n.target.type === 'user' ? 'user' : n.target.group, user?.id ?? null,
         user?.email ?? null, n.title, n.body, n.link, n.inApp, recipients],
      );
      await auditRepository.record(
        { actorId: n.sentBy.id, actorEmail: n.sentBy.email, action: 'notifications.send', entityType: 'broadcast', entityId: n.id,
          details: { audience: n.target.type === 'user' ? 'user' : n.target.group, recipients, inApp: n.inApp, hasLink: n.link !== null, title: n.title } },
        c,
      );
      return recipients;
    });
  },

  async recordPush(id: string, r: { devices: number; sent: number; error: string | null }): Promise<void> {
    await db().query('update public.admin_broadcasts set push_devices = $2, push_sent = $3, push_error = $4 where id = $1', [id, r.devices, r.sent, r.error?.slice(0, 300) ?? null]);
  },

  async list(limit: number, cursor: Keyset | null): Promise<{ rows: Array<BroadcastView & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [];
    let cur = '';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      cur = 'where (created_at, id) < ($1::timestamptz, $2::uuid)';
    }
    params.push(limit + 1);
    const { rows } = await db().query<Row>(
      `select id, audience, target_email, title, body, link, in_app, recipients, push_devices, push_sent, push_error, sent_by_email, created_at, created_at::text as cursor_value
         from public.admin_broadcasts ${cur} order by created_at desc, id desc limit $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > limit,
      rows: rows.slice(0, limit).map((r) => ({
        id: r.id, audience: r.audience, targetEmail: r.target_email, title: r.title, body: r.body, link: r.link, inApp: r.in_app, recipients: r.recipients,
        pushDevices: r.push_devices, pushSent: r.push_sent, pushError: r.push_error, sentByEmail: r.sent_by_email, createdAt: r.created_at.toISOString(), cursorValue: r.cursor_value,
      })),
    };
  },
};
