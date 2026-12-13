import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import { auditRepository, type AuditEntry } from '../audit/repository.js';
import { chatRepository } from '../chat/repository.js';
import { notificationsRepository } from '../notifications/repository.js';
import type { BusinessStatus, TargetType } from './types.js';

async function inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
/** Escapes % _ \ so a search term is matched literally. */
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// ------------------------------------------------------------------------------------------------ businesses
const BUSINESS_SELECT = `b.id, b.store_name, b.username::text as username, b.kind::text as kind, b.status::text as status, b.badge::text as badge, b.status_reason, b.suspended_until,
  b.block_publishing, b.status_changed_at, b.created_at, b.created_at::text as cursor_text, p.email::text as owner_email, p.full_name as owner_name,
  (select count(*)::int from public.reports r where r.status = 'open' and ((r.target_type = 'seller' and r.target_id = b.id)
     or (r.target_type = 'product' and r.target_id in (select id from public.products where business_id = b.id))
     or (r.target_type = 'lodge' and r.target_id in (select id from public.lodge_listings where business_id = b.id)))) as open_reports`;

interface BusinessRow {
  id: string; store_name: string; username: string; kind: string; status: BusinessStatus; badge: string | null; status_reason: string | null; suspended_until: Date | null;
  block_publishing: boolean; status_changed_at: Date | null; created_at: Date; cursor_text: string; owner_email: string | null; owner_name: string | null; open_reports: number;
}
const businessView = (r: BusinessRow) => ({
  id: r.id, storeName: r.store_name, username: r.username, kind: r.kind, status: r.status, badge: r.badge, ownerEmail: r.owner_email, ownerName: r.owner_name,
  statusReason: r.status_reason, suspendedUntil: iso(r.suspended_until), blockPublishing: r.block_publishing, statusChangedAt: iso(r.status_changed_at), openReports: r.open_reports, createdAt: r.created_at.toISOString(),
});
export type BusinessView = ReturnType<typeof businessView>;

export interface AuditView { id: string; actorId: string | null; actorEmail: string | null; action: string; entityType: string; entityId: string | null; details: Record<string, unknown>; createdAt: string }
interface AuditRow { id: string; actor_id: string | null; actor_email: string | null; action: string; entity_type: string; entity_id: string | null; details: Record<string, unknown>; created_at: Date; cursor_text: string }
const auditView = (r: AuditRow): AuditView => ({ id: r.id, actorId: r.actor_id, actorEmail: r.actor_email, action: r.action, entityType: r.entity_type, entityId: r.entity_id, details: r.details, createdAt: r.created_at.toISOString() });

export type StatusMove =
  | { to: 'active' }
  | { to: 'suspended'; reason: string; durationDays: number | null; blockPublishing: boolean }
  | { to: 'banned'; reason: string }
  | { to: 'restore' };

export type MoveResult = { ok: true; before: BusinessStatus; after: BusinessStatus; business: BusinessView } | { ok: false; reason: 'not_found' | 'bad_state'; status?: BusinessStatus };

export const moderationRepository = {
  async businesses(q: { status?: BusinessStatus | undefined; search?: string | undefined; limit: number; cursor: { t: string; id: string } | null }) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.status) { params.push(q.status); where.push(`b.status = $${params.length}::public.business_status`); }
    if (q.search) { params.push(like(q.search)); where.push(`(b.store_name ilike $${params.length} or b.username::text ilike $${params.length} or p.email::text ilike $${params.length})`); }
    if (q.cursor) { params.push(q.cursor.t, q.cursor.id); where.push(`(b.created_at, b.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`); }
    params.push(q.limit + 1);
    const { rows } = await db().query<BusinessRow>(
      `select ${BUSINESS_SELECT} from public.businesses b join public.profiles p on p.id = b.owner_id ${where.length ? `where ${where.join(' and ')}` : ''} order by b.created_at desc, b.id desc limit $${params.length}`,
      params,
    );
    return { hasMore: rows.length > q.limit, rows: rows.slice(0, q.limit).map((r) => ({ ...businessView(r), cursorText: r.cursor_text })) };
  },

  async business(id: string, q: Pick<pg.Pool, 'query'> = db()): Promise<BusinessView | null> {
    const { rows } = await q.query<BusinessRow>(`select ${BUSINESS_SELECT} from public.businesses b join public.profiles p on p.id = b.owner_id where b.id = $1`, [id]);
    return rows[0] ? businessView(rows[0]) : null;
  },

  async history(businessId: string, limit = 30): Promise<AuditView[]> {
    const { rows } = await db().query<AuditRow>(
      `select id, actor_id, actor_email, action, entity_type, entity_id, details, created_at, created_at::text as cursor_text from public.audit_logs
        where entity_type = 'business' and entity_id = $1 order by created_at desc, id desc limit $2`,
      [businessId, limit],
    );
    return rows.map(auditView);
  },

  /**
   * One status change, with its audit row, in one transaction. The status trigger (sql/038) tells the owner of a suspension, ban or restore;
   * an approval from pending is the one move it skips, so it is queued here.
   */
  async move(id: string, move: StatusMove, admin: { id: string; email: string | null }): Promise<MoveResult> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ status: BusinessStatus; owner_id: string; store_name: string }>('select status::text as status, owner_id, store_name from public.businesses where id = $1 for update', [id]);
      const cur = rows[0];
      if (!cur) return { ok: false, reason: 'not_found' } as const;
      const from = cur.status;
      const allowed = move.to === 'active' ? from === 'pending' : move.to === 'restore' ? from === 'suspended' || from === 'banned' : move.to === 'banned' ? from !== 'banned' : from !== 'banned';
      if (!allowed) return { ok: false, reason: 'bad_state', status: from } as const;

      let action: string;
      let details: Record<string, unknown>;
      if (move.to === 'suspended') {
        await c.query(
          `update public.businesses set status = 'suspended', status_reason = $2, suspended_until = case when $3::int is null then null else now() + make_interval(days => $3::int) end,
                  block_publishing = $4, status_changed_at = now(), status_changed_by = $5 where id = $1`,
          [id, move.reason, move.durationDays, move.blockPublishing, admin.id],
        );
        action = 'business.suspend';
        details = { store: cur.store_name, from, reason: move.reason, durationDays: move.durationDays, blockPublishing: move.blockPublishing };
      } else if (move.to === 'banned') {
        await c.query(`update public.businesses set status = 'banned', status_reason = $2, suspended_until = null, block_publishing = false, status_changed_at = now(), status_changed_by = $3 where id = $1`, [id, move.reason, admin.id]);
        action = 'business.ban';
        details = { store: cur.store_name, from, reason: move.reason };
      } else {
        const target = move.to === 'active' ? 'active' : null;
        await c.query(
          `update public.businesses set status = coalesce($2::public.business_status, public.restore_status_for(id)), status_reason = null, suspended_until = null, block_publishing = false, status_changed_at = now(), status_changed_by = $3 where id = $1`,
          [id, target, admin.id],
        );
        action = move.to === 'active' ? 'business.approve' : 'business.restore';
        details = { store: cur.store_name, from };
      }
      const business = await moderationRepository.business(id, c);
      if (!business) return { ok: false, reason: 'not_found' } as const;
      details.to = business.status;
      await auditRepository.record({ actorId: admin.id, actorEmail: admin.email, action, entityType: 'business', entityId: id, details }, c);
      if (move.to === 'active') {
        await notificationsRepository.queue(
          { userId: cur.owner_id, kind: 'business_approved', title: `${cur.store_name} is approved`, body: 'Your store is live. Shoppers can find it now.', link: '/dashboard', dedupeKey: `bz:${id}:approved:${Date.now()}`, data: { audience: 'seller' } },
          c,
        );
      }
      return { ok: true, before: from, after: business.status, business } as const;
    });
  },

  // ------------------------------------------------------------------------------------------------ reports
  async reports(q: { status: 'open' | 'dismissed' | 'actioned' | 'all'; targetType?: TargetType | undefined; limit: number; cursor: { t: string; id: string } | null }) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.status !== 'all') { params.push(q.status); where.push(`r.status = $${params.length}`); }
    if (q.targetType) { params.push(q.targetType); where.push(`r.target_type = $${params.length}`); }
    if (q.cursor) { params.push(q.cursor.t, q.cursor.id); where.push(`(r.created_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`); }
    params.push(q.limit + 1);
    const { rows } = await db().query<{
      id: string; target_type: TargetType; target_id: string; reason: string; details: string | null; status: 'open' | 'dismissed' | 'actioned'; handled_note: string | null; handled_at: Date | null; created_at: Date; cursor_text: string;
      reporter_email: string | null; target_label: string | null; target_status: string | null; owner_label: string | null; open_on_target: number;
    }>(
      `select r.id, r.target_type, r.target_id, r.reason, r.details, r.status, r.handled_note, r.handled_at, r.created_at, r.created_at::text as cursor_text, rp.email::text as reporter_email,
              t.label as target_label, t.status as target_status, t.owner as owner_label,
              (select count(*)::int from public.reports o where o.target_type = r.target_type and o.target_id = r.target_id and o.status = 'open') as open_on_target
         from public.reports r
         join public.profiles rp on rp.id = r.reporter_id
         left join lateral (
           select x.label, x.status, x.owner from (
             select 'product'::text as kind, p.id, p.title as label, p.status::text as status, b.store_name as owner from public.products p join public.businesses b on b.id = p.business_id
             union all select 'lodge', l.id, l.title, l.status, b.store_name from public.lodge_listings l join public.businesses b on b.id = l.business_id
             union all select 'roommate_post', m.id, coalesce(m.ref, '') || ' ' || m.apartment_area, m.status, coalesce(pr.full_name, pr.email::text) from public.roommate_posts m join public.profiles pr on pr.id = m.author_id
             union all select 'seller', s.id, s.store_name, s.status::text, s.username::text from public.businesses s
             union all select 'chat_user', u.id, coalesce(sb.store_name, nullif(btrim(u.full_name), ''), u.email::text), case when u.disabled_at is null then 'active' else 'switched off' end, u.email::text from public.profiles u left join public.businesses sb on sb.owner_id = u.id
             union all select 'chat_room', cr.id, cr.name, cr.status, 'Chat room' from public.chat_conversations cr where cr.kind = 'group'
           ) x where x.kind = r.target_type and x.id = r.target_id) t on true
        ${where.length ? `where ${where.join(' and ')}` : ''} order by r.created_at desc, r.id desc limit $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > q.limit,
      rows: rows.slice(0, q.limit).map((r) => ({
        id: r.id, targetType: r.target_type, targetId: r.target_id, targetLabel: r.target_label, targetStatus: r.target_status, ownerLabel: r.owner_label, reason: r.reason, details: r.details,
        reporterEmail: r.reporter_email, status: r.status, handledNote: r.handled_note, handledAt: iso(r.handled_at), openOnTarget: r.open_on_target, createdAt: r.created_at.toISOString(), cursorText: r.cursor_text,
      })),
    };
  },

  /**
   * Closes every open report on the same target (a second look at the same thing is not a second job) and, for a takedown, hides the target in the same transaction.
   * Returns null when the report is not found or was already handled.
   */
  async handleReport(id: string, action: 'dismiss' | 'takedown', note: string | null, admin: { id: string; email: string | null }): Promise<{ closed: number; tookDown: boolean } | null> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ target_type: TargetType; target_id: string }>("select target_type, target_id from public.reports where id = $1 and status = 'open' for update", [id]);
      const rep = rows[0];
      if (!rep) return null;
      let tookDown = false;
      let owner: { userId: string; title: string; what: string } | null = null;

      if (action === 'takedown') {
        if (rep.target_type === 'product') {
          const { rows: r } = await c.query<{ title: string; owner_id: string }>(
            `update public.products p set status = 'rejected', rejection_reason = $2, reviewed_by = $3, reviewed_at = now() from public.businesses b
              where p.id = $1 and b.id = p.business_id and p.status in ('active', 'sold_out', 'paused', 'pending_review') returning p.title, b.owner_id`,
            [rep.target_id, note, admin.id],
          );
          if (r[0]) { tookDown = true; owner = { userId: r[0].owner_id, title: r[0].title, what: 'product' }; }
        } else if (rep.target_type === 'lodge') {
          const { rows: r } = await c.query<{ title: string; owner_id: string }>(
            `update public.lodge_listings l set status = 'rejected', rejection_reason = $2 from public.businesses b
              where l.id = $1 and b.id = l.business_id and l.status in ('active', 'paused', 'pending_review') returning l.title, b.owner_id`,
            [rep.target_id, note],
          );
          if (r[0]) { tookDown = true; owner = { userId: r[0].owner_id, title: r[0].title, what: 'lodge listing' }; }
        } else if (rep.target_type === 'roommate_post') {
          const { rows: r } = await c.query<{ ref: string | null; author_id: string }>(
            "update public.roommate_posts set status = 'removed', rejection_reason = $2 where id = $1 and status in ('active', 'pending_review') returning ref, author_id",
            [rep.target_id, note],
          );
          if (r[0]) { tookDown = true; owner = { userId: r[0].author_id, title: r[0].ref ?? 'your post', what: 'roommate post' }; }
        }
        else if (rep.target_type === 'chat_room') {
          // the room is closed: nobody can write in it or join it. Its people are not told by name who reported.
          tookDown = await chatRepository.closeRoom(rep.target_id, c);
        }
        // a seller or chat_user report is only marked: suspending or banning a store is its own, deliberate step on the Businesses screen
      }

      const { rowCount } = await c.query(
        `update public.reports set status = $3, handled_by = $4, handled_at = now(), handled_note = $5 where target_type = $1 and target_id = $2 and status = 'open'`,
        [rep.target_type, rep.target_id, action === 'dismiss' ? 'dismissed' : 'actioned', admin.id, note],
      );
      const entry: AuditEntry = {
        actorId: admin.id, actorEmail: admin.email, action: action === 'dismiss' ? 'report.dismiss' : 'report.takedown', entityType: 'report', entityId: id,
        details: { targetType: rep.target_type, targetId: rep.target_id, note, closed: rowCount ?? 0, tookDown },
      };
      await auditRepository.record(entry, c);
      if (owner) {
        await notificationsRepository.queue(
          { userId: owner.userId, kind: 'listing_taken_down', title: `Your ${owner.what} was taken down`, body: `${owner.title}: ${note}`.slice(0, 500), link: owner.what === 'roommate post' ? '/account/roommates' : '/dashboard', dedupeKey: `rt:${rep.target_type}:${rep.target_id}:${id}`, data: { audience: 'seller', targetType: rep.target_type } },
          c,
        );
      }
      return { closed: rowCount ?? 0, tookDown };
    });
  },

  // ------------------------------------------------------------------------------------------------ audit viewer
  async audit(q: { area?: string | undefined; entityType?: string | undefined; entityId?: string | undefined; actor?: string | undefined; from?: string | undefined; to?: string | undefined; search?: string | undefined; limit: number; cursor: { t: string; id: string } | null }) {
    const params: unknown[] = [];
    const where: string[] = [];
    const add = (sql: string, ...vals: unknown[]) => {
      let s = sql;
      for (const v of vals) { params.push(v); s = s.replace('?', `$${params.length}`); }
      where.push(s);
    };
    if (q.area) add("action like ? escape '\\'", `${q.area.replace(/[\\%_]/g, (c) => `\\${c}`)}.%`);
    if (q.entityType) add('entity_type = ?', q.entityType);
    if (q.entityId) add('entity_id = ?', q.entityId);
    if (q.actor) add("(actor_email ilike ? escape '\\' or actor_id::text = ?)", like(q.actor), q.actor);
    if (q.from) add('created_at >= ?::timestamptz', q.from);
    if (q.to) add('created_at < ?::timestamptz', q.to);
    if (q.search) add("(action ilike ? escape '\\' or entity_id = ? or details::text ilike ? escape '\\')", like(q.search), q.search, like(q.search));
    if (q.cursor) { params.push(q.cursor.t, q.cursor.id); where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`); }
    params.push(q.limit + 1);
    const { rows } = await db().query<AuditRow>(
      `select id, actor_id, actor_email, action, entity_type, entity_id, details, created_at, created_at::text as cursor_text from public.audit_logs ${where.length ? `where ${where.join(' and ')}` : ''} order by created_at desc, id desc limit $${params.length}`,
      params,
    );
    return { hasMore: rows.length > q.limit, rows: rows.slice(0, q.limit).map((r) => ({ ...auditView(r), cursorText: r.cursor_text })) };
  },
  async auditAreas(): Promise<string[]> {
    const { rows } = await db().query<{ area: string }>("select distinct split_part(action, '.', 1) as area from public.audit_logs order by 1");
    return rows.map((r) => r.area);
  },

  // ------------------------------------------------------------------------------------------------ overview numbers
  async counts(): Promise<{ openReports: number; suspendedBusinesses: number }> {
    const { rows } = await db().query<{ openreports: number; suspended: number }>(
      "select (select count(*)::int from public.reports where status = 'open') as openreports, (select count(*)::int from public.businesses where status in ('suspended', 'banned')) as suspended",
    );
    return { openReports: rows[0]?.openreports ?? 0, suspendedBusinesses: rows[0]?.suspended ?? 0 };
  },
};
