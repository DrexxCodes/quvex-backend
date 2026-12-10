import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { BadgeKind, MyVerification, QueueItem, SubmitInput, VerificationKind, VerificationStatus, VerificationSummary } from './types.js';

interface Row {
  id: string;
  user_id: string;
  kind: VerificationKind;
  status: VerificationStatus;
  id_type: VerificationSummary['idType'];
  id_path: string | null;
  selfie_path: string | null;
  extra_path: string | null;
  details: string | null;
  consent_at: Date;
  rejection_reason: string | null;
  decided_at: Date | null;
  purge_at: Date | null;
  docs_deleted_at: Date | null;
  created_at: Date;
}

const COLS = 'v.id, v.user_id, v.kind, v.status, v.id_type, v.id_path, v.selfie_path, v.extra_path, v.details, v.consent_at, v.rejection_reason, v.decided_at, v.purge_at, v.docs_deleted_at, v.created_at';
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const summary = (r: Row): VerificationSummary => ({
  id: r.id, kind: r.kind, status: r.status, idType: r.id_type, rejectionReason: r.rejection_reason, createdAt: r.created_at.toISOString(),
  decidedAt: iso(r.decided_at), purgeAt: iso(r.purge_at), docsDeleted: r.docs_deleted_at !== null,
});

export type DecideResult = 'approved' | 'rejected' | 'noop';

export const verificationRepository = {
  async me(userId: string): Promise<Omit<MyVerification, 'requireKyc' | 'purgeDays' | 'eligibleKind' | 'canApply' | 'canDeleteDocs' | 'canUpgradeAlumni'> & { docsLeft: number }> {
    const { rows: p } = await db().query<{ badge: BadgeKind | null; badge_at: Date | null; location_id: string | null; bk: VerificationKind | null; bs: 'pending' | 'active' | 'suspended' | 'banned' | null; bb: BadgeKind | null }>(
      `select p.badge, p.badge_at, p.location_id, b.kind::text as bk, b.status::text as bs, b.badge as bb from public.profiles p left join public.businesses b on b.owner_id = p.id where p.id = $1`,
      [userId],
    );
    const { rows: v } = await db().query<Row>(`select ${COLS} from public.verifications v where v.user_id = $1 order by v.created_at desc limit 1`, [userId]);
    const { rows: d } = await db().query<{ n: number }>('select count(*)::int as n from public.verifications where user_id = $1 and decided_at is not null and docs_deleted_at is null', [userId]);
    const r = p[0];
    return {
      badge: r?.badge ?? null, badgeAt: iso(r?.badge_at ?? null), locationId: r?.location_id ?? null,
      business: r?.bk && r.bs ? { kind: r.bk, status: r.bs, badge: r.bb } : null,
      latest: v[0] ? summary(v[0]) : null, docsLeft: d[0]?.n ?? 0,
    };
  },

  /** Inserts a pending request. The unique index lets only one be pending per person, so a double tap cannot create two. */
  async create(userId: string, i: SubmitInput): Promise<VerificationSummary> {
    const { rows } = await db().query<Row>(
      `insert into public.verifications (user_id, kind, id_type, id_path, selfie_path, extra_path, details, consent_at)
       values ($1, $2, $3, $4, $5, $6, $7, now()) returning ${COLS.replaceAll('v.', '')}`,
      [userId, i.kind, i.idType, i.idPath, i.selfiePath, i.extraPath, i.details],
    );
    return summary(rows[0]!);
  },

  async decide(id: string, approve: boolean, admin: { id: string; email: string }, reason: string | null, purgeDays: number): Promise<DecideResult> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ r: DecideResult }>('select public.decide_verification($1, $2, $3, $4, $5) as r', [id, approve, admin.id, reason, purgeDays]);
      const r = rows[0]!.r;
      if (r !== 'noop') {
        await auditRepository.record({ actorId: admin.id, actorEmail: admin.email, action: approve ? 'verification.approve' : 'verification.reject', entityType: 'verification', entityId: id, details: reason ? { reason } : {} }, client);
      }
      await client.query('commit');
      return r;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async queue(status: VerificationStatus, limit: number, cursor: { t: string; id: string } | null): Promise<{ rows: Array<QueueItem & { cursorValue: string }>; hasMore: boolean }> {
    const asc = status === 'pending';
    const params: unknown[] = [status];
    let cur = '';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      cur = `and (v.created_at, v.id) ${asc ? '>' : '<'} ($2::timestamptz, $3::uuid)`;
    }
    params.push(limit + 1);
    const { rows } = await db().query<Row & { name: string | null; email: string; store_name: string | null; cursor_value: string }>(
      `select ${COLS}, p.full_name as name, p.email::text as email, b.store_name, v.created_at::text as cursor_value
         from public.verifications v join public.profiles p on p.id = v.user_id left join public.businesses b on b.owner_id = v.user_id
        where v.status = $1 ${cur} order by v.created_at ${asc ? 'asc' : 'desc'}, v.id ${asc ? 'asc' : 'desc'} limit $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > limit,
      rows: rows.slice(0, limit).map((r) => ({ id: r.id, kind: r.kind, status: r.status, name: r.name ?? r.email, email: r.email, storeName: r.store_name, createdAt: r.created_at.toISOString(), decidedAt: iso(r.decided_at), cursorValue: r.cursor_value })),
    };
  },

  async counts(): Promise<Record<string, number>> {
    const { rows } = await db().query<{ status: string; n: number }>('select status, count(*)::int as n from public.verifications group by status');
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  },

  async detail(id: string) {
    const { rows } = await db().query<Row & { name: string | null; email: string; phone: string | null; store_name: string | null; username: string | null; bkind: VerificationKind | null; bstatus: string | null; earlier: number }>(
      `select ${COLS}, p.full_name as name, p.email::text as email, p.phone, b.store_name, b.username::text as username, b.kind::text as bkind, b.status::text as bstatus,
              (select count(*)::int from public.verifications o where o.user_id = v.user_id and o.created_at < v.created_at) as earlier
         from public.verifications v join public.profiles p on p.id = v.user_id left join public.businesses b on b.owner_id = v.user_id where v.id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      row: r,
      item: { id: r.id, kind: r.kind, status: r.status, name: r.name ?? r.email, email: r.email, storeName: r.store_name, createdAt: r.created_at.toISOString(), decidedAt: iso(r.decided_at) } satisfies QueueItem,
      phone: r.phone, earlier: r.earlier,
      business: r.store_name && r.username && r.bkind && r.bstatus ? { storeName: r.store_name, username: r.username, kind: r.bkind, status: r.bstatus } : null,
    };
  },

  /** Photos still stored for this person's decided requests. Pending ones are kept: an admin still needs them. */
  async docsOf(userId: string | null, id: string | null): Promise<Array<{ id: string; paths: string[] }>> {
    const { rows } = await db().query<{ id: string; id_path: string | null; selfie_path: string | null; extra_path: string | null }>(
      `select id, id_path, selfie_path, extra_path from public.verifications
        where decided_at is not null and docs_deleted_at is null and ($1::uuid is null or user_id = $1) and ($2::uuid is null or id = $2)`,
      [userId, id],
    );
    return rows.map((r) => ({ id: r.id, paths: [r.id_path, r.selfie_path, r.extra_path].filter((p): p is string => Boolean(p)) }));
  },

  async dueForPurge(limit: number): Promise<Array<{ id: string; paths: string[] }>> {
    const { rows } = await db().query<{ id: string; id_path: string | null; selfie_path: string | null; extra_path: string | null }>(
      `select id, id_path, selfie_path, extra_path from public.verifications where decided_at is not null and docs_deleted_at is null and purge_at <= now() order by purge_at limit $1`,
      [limit],
    );
    return rows.map((r) => ({ id: r.id, paths: [r.id_path, r.selfie_path, r.extra_path].filter((p): p is string => Boolean(p)) }));
  },

  async markDeleted(id: string): Promise<boolean> {
    const { rows } = await db().query<{ ok: boolean }>('select public.mark_verification_docs_deleted($1) as ok', [id]);
    return rows[0]!.ok;
  },

  async upgradeAlumni(userId: string, locationId: string): Promise<boolean> {
    const { rows } = await db().query<{ ok: boolean }>('select public.upgrade_to_alumni($1, $2) as ok', [userId, locationId]);
    return rows[0]!.ok;
  },

  /** Used so the same code path can run inside a caller's transaction in tests. */
  client: (): Pick<pg.Pool, 'query'> => db(),
};
