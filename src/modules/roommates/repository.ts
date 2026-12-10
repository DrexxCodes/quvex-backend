import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { BrowseQuery, Gender, MyRoommatePost, PostAuthor, PreferredGender, QueueItem, RoommateAction, RoommateCard, RoommateInput, RoommatePost, RoommateStatus } from './types.js';

interface Row {
  id: string;
  ref: string;
  author_id: string;
  status: RoommateStatus;
  zone_id: string;
  cover_url: string | null;
  zone: string;
  campus: string;
  institution: string;
  state: string;
  apartment_area: string;
  move_in_date: string;
  house_notes: string;
  rent_split_kobo: string;
  own_gender: Gender;
  preferred_gender: PreferredGender;
  contact_phone: string;
  whatsapp: string | null;
  rejection_reason: string | null;
  published_at: Date | null;
  expires_at: Date | null;
  author_name: string;
  badge: PostAuthor['badge'];
  seed: string;
  cursor_value: string;
}

const SELECT = `p.id, p.ref, p.author_id, p.status, p.zone_id, p.cover_url, z.name as zone, c.name as campus, i.name as institution, s.name as state, p.apartment_area, p.move_in_date::text as move_in_date,
  p.house_notes, p.rent_split_kobo::text as rent_split_kobo, p.own_gender, p.preferred_gender, p.contact_phone, p.whatsapp, p.rejection_reason, p.published_at, p.expires_at,
  split_part(coalesce(nullif(btrim(pr.full_name), ''), 'Student'), ' ', 1) as author_name, pr.badge, md5(p.author_id::text) as seed, coalesce(p.published_at, p.created_at)::text as cursor_value`;
const FROM = `from public.roommate_posts p
  join public.locations z on z.id = p.zone_id join public.locations c on c.id = z.parent_id join public.locations i on i.id = c.parent_id join public.locations s on s.id = i.parent_id
  join public.profiles pr on pr.id = p.author_id`;

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const author = (r: Row): PostAuthor => ({ name: r.author_name, badge: r.badge, avatarSeed: r.seed });
const card = (r: Row): RoommateCard => ({
  id: r.id, ref: r.ref, coverUrl: r.cover_url, zone: r.zone, campus: r.campus, apartmentArea: r.apartment_area, moveInDate: r.move_in_date, rentSplitKobo: Number(r.rent_split_kobo),
  ownGender: r.own_gender, preferredGender: r.preferred_gender, publishedAt: iso(r.published_at), author: author(r),
});

async function photosOf(q: Pick<pg.Pool, 'query'>, postId: string): Promise<string[]> {
  const { rows } = await q.query<{ url: string }>('select url from public.roommate_media where post_id = $1 order by sort_order, created_at, id', [postId]);
  return rows.map((r) => r.url);
}
async function writePhotos(c: pg.PoolClient, postId: string, photos: string[]) {
  await c.query('delete from public.roommate_media where post_id = $1', [postId]);
  for (const [i, url] of photos.entries()) await c.query('insert into public.roommate_media (post_id, url, sort_order) values ($1, $2, $3)', [postId, url, i]);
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

const full = async (q: Pick<pg.Pool, 'query'>, r: Row): Promise<RoommatePost> => ({ ...card(r), houseNotes: r.house_notes, photos: await photosOf(q, r.id), expiresAt: iso(r.expires_at), status: r.status, institution: r.institution, state: r.state });

export const roommatesRepository = {
  async badgeOf(userId: string): Promise<string | null> {
    const { rows } = await db().query<{ badge: string | null }>('select badge from public.profiles where id = $1', [userId]);
    return rows[0]?.badge ?? null;
  },

  async countLive(userId: string): Promise<number> {
    const { rows } = await db().query<{ n: number }>(`select count(*)::int as n from public.roommate_posts where author_id = $1 and status in ('active', 'pending_review')`, [userId]);
    return rows[0]?.n ?? 0;
  },

  async create(authorId: string, i: RoommateInput, status: 'active' | 'pending_review', days: number): Promise<MyRoommatePost> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `insert into public.roommate_posts (author_id, status, zone_id, apartment_area, move_in_date, house_notes, own_gender, preferred_gender, rent_split_kobo, apartment_paid, contact_phone, whatsapp, published_at, expires_at)
         values ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, true, $10, $11, case when $2 = 'active' then now() end, case when $2 = 'active' then now() + make_interval(days => $12::int) end) returning id`,
        [authorId, status, i.zoneId, i.apartmentArea, i.moveInDate, i.houseNotes, i.ownGender, i.preferredGender, i.rentSplitKobo, i.contactPhone, i.whatsapp, days],
      );
      await writePhotos(c, rows[0]!.id, i.photos);
      return (await this.getMineWith(c, authorId, rows[0]!.id))!;
    });
  },

  async getMineWith(q: Pick<pg.Pool, 'query'>, authorId: string, id: string): Promise<MyRoommatePost | null> {
    const { rows } = await q.query<Row>(`select ${SELECT} ${FROM} where p.id = $1 and p.author_id = $2`, [id, authorId]);
    const r = rows[0];
    return r ? { ...(await full(q, r)), zoneId: r.zone_id, contactPhone: r.contact_phone, whatsapp: r.whatsapp, rejectionReason: r.rejection_reason } : null;
  },
  getMine(authorId: string, id: string) {
    return this.getMineWith(db(), authorId, id);
  },

  async listMine(authorId: string): Promise<MyRoommatePost[]> {
    const { rows } = await db().query<Row>(`select ${SELECT} ${FROM} where p.author_id = $1 and p.status <> 'removed' order by p.created_at desc limit 50`, [authorId]);
    return Promise.all(rows.map(async (r) => ({ ...(await full(db(), r)), zoneId: r.zone_id, contactPhone: r.contact_phone, whatsapp: r.whatsapp, rejectionReason: r.rejection_reason })));
  },

  /** Saves an edit under a row lock. A rejected post goes back into review (or live) with a fresh period. */
  async update(authorId: string, id: string, i: RoommateInput, resubmit: 'active' | 'pending_review', days: number): Promise<{ ok: true; post: MyRoommatePost; orphans: string[] } | { ok: false; reason: 'not_found' | 'locked' }> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ status: RoommateStatus }>('select status from public.roommate_posts where id = $1 and author_id = $2 for update', [id, authorId]);
      const cur = rows[0];
      if (!cur) return { ok: false as const, reason: 'not_found' as const };
      if (!['active', 'pending_review', 'rejected'].includes(cur.status)) return { ok: false as const, reason: 'locked' as const };
      const old = await photosOf(c, id);
      const reopen = cur.status === 'rejected';
      await c.query(
        `update public.roommate_posts set zone_id = $3, apartment_area = $4, move_in_date = $5::date, house_notes = $6, own_gender = $7, preferred_gender = $8, rent_split_kobo = $9, contact_phone = $10, whatsapp = $11,
                status = case when $12::boolean then $13 else status end,
                rejection_reason = case when $12::boolean then null else rejection_reason end,
                published_at = case when $12::boolean and $13 = 'active' then now() else published_at end,
                expires_at = case when $12::boolean and $13 = 'active' then now() + make_interval(days => $14::int) else expires_at end
          where id = $1 and author_id = $2`,
        [id, authorId, i.zoneId, i.apartmentArea, i.moveInDate, i.houseNotes, i.ownGender, i.preferredGender, i.rentSplitKobo, i.contactPhone, i.whatsapp, reopen, resubmit, days],
      );
      await writePhotos(c, id, i.photos);
      const kept = new Set(i.photos);
      return { ok: true as const, post: (await this.getMineWith(c, authorId, id))!, orphans: old.filter((u) => !kept.has(u)) };
    });
  },

  async act(authorId: string, id: string, action: RoommateAction, from: RoommateStatus[], to: RoommateStatus, days: number): Promise<boolean> {
    const { rowCount } = await db().query(
      `update public.roommate_posts set status = $4, published_at = case when $5 = 'renew' then now() else published_at end, expires_at = case when $5 = 'renew' then now() + make_interval(days => $6::int) else expires_at end
        where id = $1 and author_id = $2 and status = any($3::text[]) and ($5 <> 'renew' or status <> 'pending_review')`,
      [id, authorId, from, to, action, days],
    );
    return (rowCount ?? 0) > 0;
  },

  // ------------------------------------------------------------------------------------- public
  async browse(q: BrowseQuery, cursor: { t: string; id: string } | null): Promise<{ rows: Array<RoommateCard & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = [`p.status = 'active'`, `(p.expires_at is null or p.expires_at > now())`, `exists (select 1 from public.active_locations al where al.id = z.id)`];
    if (q.zoneId) where.push(`p.zone_id = ${add(q.zoneId)}::uuid`);
    if (q.campusId) where.push(`z.parent_id = ${add(q.campusId)}::uuid`);
    if (q.gender) where.push(`p.own_gender = ${add(q.gender)}::text`);
    if (q.lookingAs) {
      const g = add(q.lookingAs);
      where.push(`p.own_gender = ${g}::text and p.preferred_gender in (${g}::text, 'any')`);
    }
    if (q.minBudget !== undefined) where.push(`p.rent_split_kobo >= ${add(q.minBudget)}::bigint`);
    if (q.maxBudget !== undefined) where.push(`p.rent_split_kobo <= ${add(q.maxBudget)}::bigint`);
    if (q.moveInFrom) where.push(`p.move_in_date >= ${add(q.moveInFrom)}::date`);
    if (q.moveInTo) where.push(`p.move_in_date <= ${add(q.moveInTo)}::date`);
    if (cursor) where.push(`(p.published_at, p.id) < (${add(cursor.t)}::timestamptz, ${add(cursor.id)}::uuid)`);
    const lim = add(q.limit + 1);
    const { rows } = await db().query<Row>(`select ${SELECT} ${FROM} where ${where.join(' and ')} order by p.published_at desc, p.id desc limit ${lim}`, params);
    return { hasMore: rows.length > q.limit, rows: rows.slice(0, q.limit).map((r) => ({ ...card(r), cursorValue: r.cursor_value })) };
  },

  /** One post by its reference. Live posts open for everyone; filled and expired ones still open (a shared link says so). */
  async byRef(ref: string, viewerId: string | null): Promise<RoommatePost | null> {
    const { rows } = await db().query<Row>(`select ${SELECT} ${FROM} where p.ref = $1 and (p.status in ('active', 'filled', 'expired') or ($2::uuid is not null and p.author_id = $2::uuid))`, [ref, viewerId]);
    return rows[0] ? full(db(), rows[0]) : null;
  },

  async contactOf(ref: string): Promise<{ id: string; authorId: string; ref: string; area: string; phone: string; whatsapp: string | null; status: RoommateStatus } | null> {
    const { rows } = await db().query<{ id: string; author_id: string; ref: string; apartment_area: string; contact_phone: string; whatsapp: string | null; status: RoommateStatus }>(
      'select id, author_id, ref, apartment_area, contact_phone, whatsapp, status from public.roommate_posts where ref = $1', [ref],
    );
    const r = rows[0];
    return r ? { id: r.id, authorId: r.author_id, ref: r.ref, area: r.apartment_area, phone: r.contact_phone, whatsapp: r.whatsapp, status: r.status } : null;
  },

  async logContact(kind: 'lodge' | 'roommate', targetId: string, userId: string, agreed: boolean): Promise<void> {
    await db().query('insert into public.contact_logs (kind, target_id, user_id, agreed_at) values ($1, $2, $3, case when $4 then now() end)', [kind, targetId, userId, agreed]);
  },

  async expire(): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.expire_roommate_posts() as n');
    return rows[0]?.n ?? 0;
  },

  // ------------------------------------------------------------------------------------- reports
  async report(reporterId: string, r: { targetType: string; targetId: string; reason: string; details: string | null }): Promise<'created' | 'duplicate' | 'not_found'> {
    const exists = await db().query(
      r.targetType === 'roommate_post' ? 'select 1 from public.roommate_posts where id = $1'
      : r.targetType === 'lodge' ? 'select 1 from public.lodge_listings where id = $1'
      : r.targetType === 'product' ? 'select 1 from public.products where id = $1'
      : 'select 1 from public.businesses where id = $1',
      [r.targetId],
    );
    if (!exists.rowCount) return 'not_found';
    const { rowCount } = await db().query('insert into public.reports (target_type, target_id, reporter_id, reason, details) values ($1, $2, $3, $4, $5) on conflict do nothing', [r.targetType, r.targetId, reporterId, r.reason, r.details]);
    return (rowCount ?? 0) > 0 ? 'created' : 'duplicate';
  },

  // ------------------------------------------------------------------------------------- admin
  async queue(status: RoommateStatus, limit: number, cursor: { t: string; id: string } | null): Promise<{ rows: Array<QueueItem & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [status];
    let cur = '';
    if (cursor) { params.push(cursor.t, cursor.id); cur = 'and (p.created_at, p.id) > ($2::timestamptz, $3::uuid)'; }
    params.push(limit + 1);
    const { rows } = await db().query<Row & { reports: number; created_at: Date; full_name: string | null }>(
      `select ${SELECT}, p.created_at, pr.full_name, (select count(*)::int from public.reports r where r.target_type = 'roommate_post' and r.target_id = p.id and r.status = 'open') as reports
         ${FROM} where p.status = $1 ${cur} order by p.created_at asc, p.id asc limit $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > limit,
      rows: rows.slice(0, limit).map((r) => ({ id: r.id, ref: r.ref, coverUrl: r.cover_url, zone: r.zone, campus: r.campus, apartmentArea: r.apartment_area, rentSplitKobo: Number(r.rent_split_kobo), authorName: r.full_name ?? r.author_name, createdAt: r.created_at.toISOString(), reports: r.reports, cursorValue: r.created_at.toISOString() })),
    };
  },

  async postForReview(id: string): Promise<(RoommatePost & { zoneId: string; contactPhone: string; whatsapp: string | null; rejectionReason: string | null; authorEmail: string }) | null> {
    const { rows } = await db().query<Row & { email: string }>(`select ${SELECT}, pr.email::text as email ${FROM} where p.id = $1`, [id]);
    const r = rows[0];
    return r ? { ...(await full(db(), r)), zoneId: r.zone_id, contactPhone: r.contact_phone, whatsapp: r.whatsapp, rejectionReason: r.rejection_reason, authorEmail: r.email } : null;
  },

  async decide(id: string, d: { kind: 'approve'; days: number } | { kind: 'reject'; reason: string }, actor: { id: string; email: string }): Promise<boolean> {
    return inTransaction(async (c) => {
      const approve = d.kind === 'approve';
      const { rows } = approve
        ? await c.query<{ ref: string }>(`update public.roommate_posts set status = 'active', published_at = now(), expires_at = now() + make_interval(days => $2::int), reviewed_by = $3, reviewed_at = now(), rejection_reason = null where id = $1 and status = 'pending_review' returning ref`, [id, d.days, actor.id])
        : await c.query<{ ref: string }>(`update public.roommate_posts set status = 'rejected', reviewed_by = $3, reviewed_at = now(), rejection_reason = $2 where id = $1 and status = 'pending_review' returning ref`, [id, d.reason, actor.id]);
      if (!rows[0]) return false;
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: approve ? 'roommate.approve' : 'roommate.reject', entityType: 'roommate_post', entityId: id, details: { ref: rows[0].ref, ...(approve ? {} : { reason: d.reason }) } }, c);
      return true;
    });
  },

  async pendingCount(): Promise<number> {
    const { rows } = await db().query<{ n: number }>(`select count(*)::int as n from public.roommate_posts where status = 'pending_review'`);
    return rows[0]?.n ?? 0;
  },
};
