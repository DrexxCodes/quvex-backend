import type pg from 'pg';
import { escapeLike } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { Cursor } from './cursor.js';
import type { AgentBrief, BrowseQuery, LodgeCard, LodgeDetail, LodgeInput, LodgeMedia, LodgeStatus, RoomType, SellerLodge, SellerLodgeListItem } from './types.js';
import { availabilityOf, publishIssues } from './rules.js';

interface LodgeRow {
  id: string;
  business_id: string;
  slug: string;
  title: string;
  description: string;
  status: LodgeStatus;
  room_type: RoomType | null;
  annual_rent_kobo: string;
  caution_fee_kobo: string;
  agency_fee_kobo: string;
  total_kobo: string;
  state: string | null;
  institution: string | null;
  campus: string | null;
  zone: string | null;
  address: string | null;
  zone_id: string | null;
  amenities: string[];
  cover_url: string | null;
  rejection_reason: string | null;
  submitted_at: Date | null;
  published_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = `l.id, l.business_id, l.slug, l.title, l.description, l.status, l.room_type, l.annual_rent_kobo::text as annual_rent_kobo,
  l.caution_fee_kobo::text as caution_fee_kobo, l.agency_fee_kobo::text as agency_fee_kobo, l.total_kobo::text as total_kobo,
  l.state, l.institution, l.campus, l.zone, l.address, l.zone_id, l.amenities, l.cover_url, l.rejection_reason, l.submitted_at, l.published_at, l.expires_at, l.created_at, l.updated_at`;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

async function mediaOf(q: Pick<pg.Pool, 'query'>, listingId: string): Promise<LodgeMedia[]> {
  const { rows } = await q.query<{ id: string; kind: 'image' | 'video'; url: string; sort_order: number }>(
    `select id, kind::text as kind, url, sort_order from public.lodge_media where listing_id = $1 order by sort_order, created_at, id`,
    [listingId],
  );
  return rows.map((m) => ({ id: m.id, kind: m.kind, url: m.url, sortOrder: m.sort_order }));
}

async function escrowOf(q: Pick<pg.Pool, 'query'>, listingId: string): Promise<{ id: string; status: string } | null> {
  const { rows } = await q.query<{ id: string; status: string }>(
    `select id, status from public.escrows where listing_id = $1 and status in ('held', 'disputed', 'released') order by created_at desc limit 1`,
    [listingId],
  );
  return rows[0] ?? null;
}

async function toSellerLodge(q: Pick<pg.Pool, 'query'>, r: LodgeRow): Promise<SellerLodge> {
  const [media, escrow] = await Promise.all([mediaOf(q, r.id), escrowOf(q, r.id)]);
  const lodge: SellerLodge = {
    id: r.id, slug: r.slug, title: r.title, description: r.description, status: r.status, roomType: r.room_type,
    annualRentKobo: Number(r.annual_rent_kobo), cautionFeeKobo: Number(r.caution_fee_kobo), agencyFeeKobo: Number(r.agency_fee_kobo), totalKobo: Number(r.total_kobo),
    state: r.state, institution: r.institution, campus: r.campus, zone: r.zone, address: r.address, amenities: r.amenities, coverUrl: r.cover_url, zoneId: r.zone_id, media,
    rejectionReason: r.rejection_reason, submittedAt: iso(r.submitted_at), publishedAt: iso(r.published_at), expiresAt: iso(r.expires_at),
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(), publishIssues: [], escrow,
  };
  lodge.publishIssues = publishIssues({ ...lodge, imageCount: media.filter((m) => m.kind === 'image').length });
  return lodge;
}

const FIELD_VALUES = (i: LodgeInput, title: string) => [
  title, i.description, i.roomType, i.annualRentKobo, i.cautionFeeKobo, i.agencyFeeKobo, i.state, i.institution, i.campus, i.zone, i.address, i.amenities, i.zoneId,
];

async function writeMedia(client: pg.PoolClient, listingId: string, media: LodgeInput['media']) {
  await client.query('delete from public.lodge_media where listing_id = $1', [listingId]);
  for (const [i, m] of media.entries()) {
    await client.query('insert into public.lodge_media (listing_id, kind, url, sort_order) values ($1, $2::public.media_kind, $3, $4)', [listingId, m.kind, m.url, i]);
  }
}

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

export type WriteResult = { ok: true; lodge: SellerLodge; orphans: string[] } | { ok: false; reason: 'not_found' };

export interface QueueItem {
  id: string;
  title: string;
  coverUrl: string | null;
  totalKobo: number;
  zone: string | null;
  campus: string | null;
  storeName: string;
  submittedAt: string | null;
}

export interface ReviewBusiness {
  id: string;
  storeName: string;
  username: string;
  kind: AgentBrief['kind'];
  status: string;
  contactPhone: string;
  createdAt: string;
}

export const lodgesRepository = {
  // ------------------------------------------------------------------------------------- seller
  async getBusinessGate(businessId: string): Promise<{ status: 'pending' | 'active' | 'suspended' | 'banned'; blockPublishing: boolean } | null> {
    const { rows } = await db().query<{ status: 'pending' | 'active' | 'suspended' | 'banned'; block_publishing: boolean }>('select status, block_publishing from public.businesses where id = $1', [businessId]);
    return rows[0] ? { status: rows[0].status, blockPublishing: rows[0].block_publishing } : null;
  },

  async get(businessId: string, id: string): Promise<SellerLodge | null> {
    const { rows } = await db().query<LodgeRow>(`select ${COLUMNS} from public.lodge_listings l where l.id = $1 and l.business_id = $2`, [id, businessId]);
    return rows[0] ? toSellerLodge(db(), rows[0]) : null;
  },

  async getAny(id: string): Promise<SellerLodge | null> {
    const { rows } = await db().query<LodgeRow>(`select ${COLUMNS} from public.lodge_listings l where l.id = $1`, [id]);
    return rows[0] ? toSellerLodge(db(), rows[0]) : null;
  },

  async create(businessId: string, input: LodgeInput, title: string, slug: string): Promise<SellerLodge> {
    return inTransaction(async (client) => {
      const { rows } = await client.query<LodgeRow>(
        `insert into public.lodge_listings (business_id, slug, title, description, room_type, annual_rent_kobo, caution_fee_kobo, agency_fee_kobo, state, institution, campus, zone, address, amenities, zone_id)
         values ($14, $15, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         returning id`,
        [...FIELD_VALUES(input, title), businessId, slug],
      );
      const id = rows[0]!.id;
      await writeMedia(client, id, input.media);
      const { rows: full } = await client.query<LodgeRow>(`select ${COLUMNS} from public.lodge_listings l where l.id = $1`, [id]);
      return toSellerLodge(client, full[0]!);
    });
  },

  /** Saves everything under a row lock. `check` sees the stored lodge first and may throw (a live lodge must stay complete). */
  async update(businessId: string, id: string, input: LodgeInput, title: string, check: (current: { status: LodgeStatus }) => void | Promise<void>): Promise<WriteResult> {
    return inTransaction(async (client) => {
      const { rows } = await client.query<{ status: LodgeStatus }>('select status from public.lodge_listings where id = $1 and business_id = $2 for update', [id, businessId]);
      const current = rows[0];
      if (!current) return { ok: false as const, reason: 'not_found' as const };
      await check(current);

      const { rows: old } = await client.query<{ url: string }>('select url from public.lodge_media where listing_id = $1', [id]);
      await client.query(
        `update public.lodge_listings set title = $1, description = $2, room_type = $3, annual_rent_kobo = $4, caution_fee_kobo = $5, agency_fee_kobo = $6,
                state = $7, institution = $8, campus = $9, zone = $10, address = $11, amenities = $12, zone_id = $13 where id = $14`,
        [...FIELD_VALUES(input, title), id],
      );
      await writeMedia(client, id, input.media);
      const kept = new Set(input.media.map((m) => m.url));
      const { rows: full } = await client.query<LodgeRow>(`select ${COLUMNS} from public.lodge_listings l where l.id = $1`, [id]);
      return { ok: true as const, lodge: await toSellerLodge(client, full[0]!), orphans: old.map((o) => o.url).filter((u) => !kept.has(u)) };
    });
  },

  /** Moves a lodge between statuses only if it is still in `from` (a double click or a second tab changes nothing). */
  async setStatus(businessId: string, id: string, from: LodgeStatus, to: LodgeStatus, opts: { newPeriod: boolean; days: number }): Promise<boolean> {
    const { rowCount } = await db().query(
      `update public.lodge_listings
          set status = $4::text,
              published_at = case when $4::text = 'active' and $5::boolean then now() else published_at end,
              expires_at = case when $4::text = 'active' and $5::boolean then now() + make_interval(days => $6::int) else expires_at end,
              submitted_at = case when $4::text = 'pending_review' then now() else submitted_at end,
              rejection_reason = case when $4::text in ('pending_review', 'active') then null else rejection_reason end
        where id = $1 and business_id = $2 and status = $3::text`,
      [id, businessId, from, to, opts.newPeriod, opts.days],
    );
    return (rowCount ?? 0) > 0;
  },

  /** Deletes a draft or rejected lodge. Returns the media URLs it had (for cleanup), or null if it changed meanwhile. */
  async remove(businessId: string, id: string, statuses: LodgeStatus[]): Promise<string[] | null> {
    return inTransaction(async (client) => {
      const { rows } = await client.query<{ id: string }>('select id from public.lodge_listings where id = $1 and business_id = $2 and status = any($3::text[]) for update', [id, businessId, statuses]);
      if (!rows[0]) return null;
      const { rows: urls } = await client.query<{ url: string }>('select url from public.lodge_media where listing_id = $1', [id]);
      await client.query('delete from public.lodge_listings where id = $1', [id]);
      return urls.map((u) => u.url);
    });
  },

  /** Files nothing points at any more (checked across products and lodges: they share one bucket). */
  async unreferencedUrls(urls: string[]): Promise<string[]> {
    if (!urls.length) return [];
    const { rows } = await db().query<{ url: string }>(
      `select url from public.lodge_media where url = any($1::text[])
       union select url from public.roommate_media where url = any($1::text[])
       union select url from public.product_media where url = any($1::text[])
       union select image_url from public.variation_values where image_url = any($1::text[])`,
      [urls],
    );
    const used = new Set(rows.map((r) => r.url));
    return [...new Set(urls)].filter((u) => !used.has(u));
  },

  async list(businessId: string, f: { status?: LodgeStatus | undefined; q?: string | undefined; limit: number }, cursor: { v: string; id: string } | null): Promise<{ rows: Array<SellerLodgeListItem & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [businessId];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = ['l.business_id = $1'];
    if (f.status) where.push(`l.status = ${add(f.status)}::text`);
    for (const term of (f.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5)) where.push(`lower(l.title) like ${add(`%${escapeLike(term)}%`)} escape '\\'`);
    if (cursor) where.push(`(l.updated_at, l.id) < (${add(cursor.v)}::timestamptz, ${add(cursor.id)}::uuid)`);
    const limit = add(f.limit + 1);
    const { rows } = await db().query<LodgeRow & { cursor_value: string }>(
      `select ${COLUMNS}, l.updated_at::text as cursor_value from public.lodge_listings l where ${where.join(' and ')} order by l.updated_at desc, l.id desc limit ${limit}`,
      params,
    );
    const hasMore = rows.length > f.limit;
    return {
      hasMore,
      rows: rows.slice(0, f.limit).map((r) => ({
        id: r.id, slug: r.slug, title: r.title, status: r.status, coverUrl: r.cover_url, totalKobo: Number(r.total_kobo), annualRentKobo: Number(r.annual_rent_kobo),
        campus: r.campus, zone: r.zone, state: r.state, roomType: r.room_type, expiresAt: iso(r.expires_at), updatedAt: r.updated_at.toISOString(), rejectionReason: r.rejection_reason,
        cursorValue: r.cursor_value,
      })),
    };
  },

  async counts(businessId: string): Promise<Record<string, number>> {
    const { rows } = await db().query<{ status: string; n: number }>('select status, count(*)::int as n from public.lodge_listings where business_id = $1 group by status', [businessId]);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = r.n;
    return out;
  },

  // ------------------------------------------------------------------------------------- public
  /** The live lodges: active, not past their date, store not banned. One query, keyset paged, 20 per page by default. */
  async browse(q: BrowseQuery, cursor: Cursor | null): Promise<{ rows: Array<LodgeCard & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = [`l.status = 'active'`, `(l.expires_at is null or l.expires_at > now())`, `b.status <> 'banned'`];
    for (const term of (q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5)) {
      const p = add(`%${escapeLike(term)}%`);
      where.push(`(lower(l.title) like ${p} escape '\\' or lower(coalesce(l.zone, '')) like ${p} escape '\\' or lower(coalesce(l.campus, '')) like ${p} escape '\\')`);
    }
    if (q.state) where.push(`lower(l.state) = lower(${add(q.state)}::text)`);
    if (q.campus) where.push(`lower(l.campus) = lower(${add(q.campus)}::text)`);
    if (q.zone) where.push(`lower(l.zone) = lower(${add(q.zone)}::text)`);
    if (q.zoneId) where.push(`l.zone_id = ${add(q.zoneId)}::uuid`);
    if (q.campusId) where.push(`l.zone_id in (select id from public.locations where parent_id = ${add(q.campusId)}::uuid)`);
    if (q.roomType) where.push(`l.room_type = ${add(q.roomType)}::text`);
    if (q.minPrice !== undefined) where.push(`l.total_kobo >= ${add(q.minPrice)}::bigint`);
    if (q.maxPrice !== undefined) where.push(`l.total_kobo <= ${add(q.maxPrice)}::bigint`);

    const sortExpr = q.sort === 'new' ? 'l.published_at' : 'l.total_kobo';
    const dir = q.sort === 'price_asc' ? 'asc' : 'desc';
    if (cursor) {
      const cmp = dir === 'asc' ? '>' : '<';
      where.push(`(${sortExpr}, l.id) ${cmp} (${add(cursor.v)}::${q.sort === 'new' ? 'timestamptz' : 'bigint'}, ${add(cursor.id)}::uuid)`);
    }
    const limit = add(q.limit + 1);
    const { rows } = await db().query<LodgeRow & { cursor_value: string; store_name: string; username: string; logo_url: string | null; kind: AgentBrief['kind']; badge: AgentBrief['badge'] }>(
      `select ${COLUMNS}, ${sortExpr}::text as cursor_value, b.store_name, b.username::text as username, b.logo_url, b.kind::text as kind, b.badge
         from public.lodge_listings l join public.businesses b on b.id = l.business_id
        where ${where.join(' and ')} order by ${sortExpr} ${dir}, l.id ${dir} limit ${limit}`,
      params,
    );
    const hasMore = rows.length > q.limit;
    return {
      hasMore,
      rows: rows.slice(0, q.limit).map((r) => ({
        id: r.id, slug: r.slug, title: r.title, coverUrl: r.cover_url, totalKobo: Number(r.total_kobo), annualRentKobo: Number(r.annual_rent_kobo), roomType: r.room_type,
        state: r.state, campus: r.campus, zone: r.zone, publishedAt: iso(r.published_at), agent: { username: r.username, storeName: r.store_name, logoUrl: r.logo_url, kind: r.kind, badge: r.badge },
        cursorValue: r.cursor_value,
      })),
    };
  },

  /**
   * One lodge for its page. Active, rented and expired lodges open (a shared link to a lodge that just got taken says so instead of
   * a 404); drafts, paused, rejected and archived lodges, and banned stores, are not found. `viewerId` is the signed-in student, so
   * a payment they started themselves never shows as "someone else is paying".
   */
  async detail(slug: string, viewerId: string | null, reservationMinutes: number): Promise<{ lodge: Omit<LodgeDetail, 'quote' | 'autoReleaseDays'>; businessId: string; feeMode: 'absorb' | 'pass' } | null> {
    const { rows } = await db().query<LodgeRow & { store_name: string; username: string; logo_url: string | null; kind: AgentBrief['kind']; badge: AgentBrief['badge']; joined_at: Date; fee_mode: 'absorb' | 'pass'; reserved: boolean }>(
      `select ${COLUMNS}, b.store_name, b.username::text as username, b.logo_url, b.kind::text as kind, b.badge, b.created_at as joined_at, b.fee_mode,
              exists (select 1 from public.escrows x where x.listing_id = l.id and x.status = 'pending_payment'
                         and x.created_at > now() - make_interval(mins => $3::int) and ($2::uuid is null or x.buyer_id <> $2::uuid)) as reserved
         from public.lodge_listings l join public.businesses b on b.id = l.business_id
        where l.slug = $1 and l.status in ('active', 'rented', 'expired') and b.status <> 'banned'`,
      [slug, viewerId, reservationMinutes],
    );
    const r = rows[0];
    if (!r) return null;
    const media = await mediaOf(db(), r.id);
    return {
      businessId: r.business_id,
      feeMode: r.fee_mode,
      lodge: {
        id: r.id, slug: r.slug, title: r.title, coverUrl: r.cover_url, totalKobo: Number(r.total_kobo), annualRentKobo: Number(r.annual_rent_kobo), roomType: r.room_type,
        state: r.state, campus: r.campus, zone: r.zone, publishedAt: iso(r.published_at), agent: { username: r.username, storeName: r.store_name, logoUrl: r.logo_url, kind: r.kind, badge: r.badge },
        description: r.description, institution: r.institution, address: r.address, cautionFeeKobo: Number(r.caution_fee_kobo), agencyFeeKobo: Number(r.agency_fee_kobo),
        amenities: r.amenities, media, expiresAt: iso(r.expires_at),
        availability: availabilityOf({ status: r.status, expiresAt: r.expires_at }, r.reserved),
        agentInfo: { username: r.username, storeName: r.store_name, logoUrl: r.logo_url, kind: r.kind, badge: r.badge, joinedAt: r.joined_at.toISOString() },
      },
    };
  },

  async contactInfo(lodgeId: string): Promise<{ status: string; title: string; slug: string; ownerId: string; phone: string; whatsapp: string | null } | null> {
    const { rows } = await db().query<{ status: string; title: string; slug: string; owner_id: string; contact_phone: string; whatsapp: string | null }>(
      `select l.status, l.title, l.slug, b.owner_id, b.contact_phone, b.whatsapp from public.lodge_listings l join public.businesses b on b.id = l.business_id where l.id = $1 and b.status <> 'banned'`,
      [lodgeId],
    );
    const r = rows[0];
    return r ? { status: r.status, title: r.title, slug: r.slug, ownerId: r.owner_id, phone: r.contact_phone, whatsapp: r.whatsapp } : null;
  },

  // ------------------------------------------------------------------------------------- admin review
  async countPending(): Promise<number> {
    const { rows } = await db().query<{ n: number }>(`select count(*)::int as n from public.lodge_listings where status = 'pending_review'`);
    return rows[0]?.n ?? 0;
  },

  async listPending(limit: number, cursor: { t: string; id: string } | null): Promise<{ rows: Array<QueueItem & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = [`l.status = 'pending_review'`];
    if (cursor) where.push(`(l.submitted_at, l.id) > (${add(cursor.t)}::timestamptz, ${add(cursor.id)}::uuid)`);
    const lim = add(limit + 1);
    const { rows } = await db().query<{ id: string; title: string; cover_url: string | null; total_kobo: string; zone: string | null; campus: string | null; store_name: string; submitted_at: Date | null; cursor_value: string }>(
      `select l.id, l.title, l.cover_url, l.total_kobo::text as total_kobo, l.zone, l.campus, b.store_name, l.submitted_at, l.submitted_at::text as cursor_value
         from public.lodge_listings l join public.businesses b on b.id = l.business_id
        where ${where.join(' and ')} order by l.submitted_at asc, l.id asc limit ${lim}`,
      params,
    );
    const hasMore = rows.length > limit;
    return {
      hasMore,
      rows: rows.slice(0, limit).map((r) => ({ id: r.id, title: r.title, coverUrl: r.cover_url, totalKobo: Number(r.total_kobo), zone: r.zone, campus: r.campus, storeName: r.store_name, submittedAt: iso(r.submitted_at), cursorValue: r.cursor_value })),
    };
  },

  async businessOf(lodgeId: string): Promise<ReviewBusiness | null> {
    const { rows } = await db().query<{ id: string; store_name: string; username: string; kind: AgentBrief['kind']; status: string; contact_phone: string; created_at: Date }>(
      `select b.id, b.store_name, b.username::text as username, b.kind::text as kind, b.status::text as status, b.contact_phone, b.created_at
         from public.lodge_listings l join public.businesses b on b.id = l.business_id where l.id = $1`,
      [lodgeId],
    );
    const r = rows[0];
    return r ? { id: r.id, storeName: r.store_name, username: r.username, kind: r.kind, status: r.status, contactPhone: r.contact_phone, createdAt: r.created_at.toISOString() } : null;
  },

  /** Approve or reject a lodge that is waiting. Only a `pending_review` row changes, so two admins cannot both decide. The audit row is part of the same transaction. */
  async decide(id: string, decision: { kind: 'approve'; days: number } | { kind: 'reject'; reason: string }, actor: { id: string; email: string }): Promise<{ ok: true; status: 'active' | 'rejected' } | { ok: false }> {
    return inTransaction(async (client) => {
      const approve = decision.kind === 'approve';
      const { rows } = approve
        ? await client.query<{ title: string }>(
            `update public.lodge_listings set status = 'active', published_at = now(), expires_at = now() + make_interval(days => $2::int), reviewed_at = now(), reviewed_by = $3, rejection_reason = null
              where id = $1 and status = 'pending_review' returning title`,
            [id, decision.days, actor.id],
          )
        : await client.query<{ title: string }>(
            `update public.lodge_listings set status = 'rejected', reviewed_at = now(), reviewed_by = $3, rejection_reason = $2
              where id = $1 and status = 'pending_review' returning title`,
            [id, decision.reason, actor.id],
          );
      if (!rows[0]) return { ok: false as const };
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: approve ? 'lodge.approve' : 'lodge.reject', entityType: 'lodge', entityId: id, details: { title: rows[0].title, ...(approve ? {} : { reason: decision.reason }) } }, client);
      return { ok: true as const, status: approve ? ('active' as const) : ('rejected' as const) };
    });
  },
};
