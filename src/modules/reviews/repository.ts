import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { db } from '../../providers/supabase/index.js';
import type { AdminReviewView, EditResult, OwnReviewRow, RemoveResult, ReviewItem, ReviewView, SubmitResult } from './types.js';

interface Row {
  id: string;
  rating: number;
  body: string | null;
  reviewer_name: string;
  created_at: string;
  edited_at: Date | null;
  items: ReviewItem[];
}

const toView = (r: Row): ReviewView => ({ id: r.id, rating: r.rating, body: r.body, reviewerName: r.reviewer_name, createdAt: new Date(r.created_at).toISOString(), editedAt: r.edited_at ? r.edited_at.toISOString() : null, items: r.items });

interface OwnRow { id: string; rating: number; body: string | null; created_at: Date; edited_at: Date | null; removed_at: Date | null; removed_reason: string | null }
const toOwn = (r: OwnRow | undefined): OwnReviewRow | null => (r ? { id: r.id, rating: r.rating, body: r.body, createdAt: r.created_at, editedAt: r.edited_at, removedAt: r.removed_at, removedReason: r.removed_reason } : null);
const OWN_COLUMNS = 'id, rating, body, created_at, edited_at, removed_at, removed_reason';

type Submitted = { result: string; id?: string; average?: string | number | null; count?: number };

export const reviewsRepository = {
  /** Saves the review of an order and updates the seller's rating in one transaction (sql/048). */
  async submit(i: { orderId: string; rating: number; body: string | undefined; name: string; reviewerId: string | null }): Promise<SubmitResult> {
    const { rows } = await db().query<{ r: Submitted }>('select public.submit_seller_review($1, $2, $3, $4, $5) as r', [i.orderId, i.rating, i.body ?? null, i.name, i.reviewerId]);
    return mapSubmit(rows[0]!.r);
  },

  /** The same for a lodge booking, once it is released (sql/049). */
  async submitLodge(i: { escrowId: string; rating: number; body: string | undefined; name: string; reviewerId: string | null }): Promise<SubmitResult> {
    const { rows } = await db().query<{ r: Submitted }>('select public.submit_lodge_review($1, $2, $3, $4, $5) as r', [i.escrowId, i.rating, i.body ?? null, i.name, i.reviewerId]);
    return mapSubmit(rows[0]!.r);
  },

  /** The buyer changes the stars and words of their own review, if the edit window is still open (sql/049). */
  async edit(i: { reviewId: string; rating: number; body: string | undefined; windowHours: number }): Promise<EditResult> {
    const { rows } = await db().query<{ r: { result: string; average?: string | number | null; count?: number } }>('select public.edit_seller_review($1, $2, $3, $4) as r', [i.reviewId, i.rating, i.body ?? null, i.windowHours]);
    const r = rows[0]!.r;
    if (r.result === 'ok') return { result: 'ok', average: r.average === null || r.average === undefined ? null : Number(r.average), count: Number(r.count) };
    return { result: r.result as 'not_found' | 'removed' | 'window_closed' };
  },

  /** An admin removes a review. The rating, the audit log and the reviewer's notification are all handled in the database function (sql/049). */
  async remove(i: { reviewId: string; adminId: string; adminEmail: string | null; reason: string }): Promise<RemoveResult> {
    const { rows } = await db().query<{ r: { result: string; average?: string | number | null; count?: number } }>('select public.remove_seller_review($1, $2, $3, $4) as r', [i.reviewId, i.adminId, i.adminEmail, i.reason]);
    const r = rows[0]!.r;
    if (r.result === 'ok') return { result: 'ok', average: r.average === null || r.average === undefined ? null : Number(r.average), count: Number(r.count) };
    return { result: r.result as 'not_found' | 'already_removed' };
  },

  /** The review of one order, for its page. Includes a removed one, so the buyer can be told and cannot post another. */
  async forOrder(orderId: string): Promise<OwnReviewRow | null> {
    const { rows } = await db().query<OwnRow>(`select ${OWN_COLUMNS} from public.seller_reviews where order_id = $1`, [orderId]);
    return toOwn(rows[0]);
  },

  async byId(id: string): Promise<OwnReviewRow | null> {
    const { rows } = await db().query<OwnRow>(`select ${OWN_COLUMNS} from public.seller_reviews where id = $1`, [id]);
    return toOwn(rows[0]);
  },

  async forEscrow(escrowId: string): Promise<OwnReviewRow | null> {
    const { rows } = await db().query<OwnRow>(`select ${OWN_COLUMNS} from public.seller_reviews where escrow_id = $1`, [escrowId]);
    return toOwn(rows[0]);
  },

  /** A store's rating row by username, or null for an unknown or banned store. */
  async storeRating(username: string): Promise<{ id: string; average: number | null; count: number } | null> {
    const { rows } = await db().query<{ id: string; avg: string | null; n: number }>(
      `select id, rating_avg::text as avg, rating_count as n from public.businesses where username = $1 and status <> 'banned'`,
      [username],
    );
    const r = rows[0];
    return r ? { id: r.id, average: r.avg === null ? null : Number(r.avg), count: r.n } : null;
  },

  /** The same by id, for the admin. A banned store still has reviews an admin may need to clean up. */
  async ratingOf(businessId: string): Promise<{ average: number | null; count: number } | null> {
    const { rows } = await db().query<{ avg: string | null; n: number }>('select rating_avg::text as avg, rating_count as n from public.businesses where id = $1', [businessId]);
    const r = rows[0];
    return r ? { average: r.avg === null ? null : Number(r.avg), count: r.n } : null;
  },

  /** Newest first, keyset paged, removed reviews left out. Items link a product or lodge only while it is still listed. */
  async list(businessId: string, limit: number, cursor: string | undefined): Promise<{ items: ReviewView[]; nextCursor: string | null }> {
    const params: unknown[] = [businessId, limit + 1];
    let keyset = '';
    if (cursor) {
      const k = decodeKeyset(cursor);
      params.push(k.t, k.id);
      keyset = 'and (r.created_at, r.id) < ($3::timestamptz, $4::uuid)';
    }
    const { rows } = await db().query<Row>(
      `select r.id, r.rating, r.body, r.reviewer_name, r.created_at::text as created_at, r.edited_at,
              (select coalesce(jsonb_agg(jsonb_build_object(
                        'productId', case when p.id is not null and p.status in ('active', 'sold_out') then p.id end,
                        'lodgeSlug', case when l.id is not null and l.status in ('active', 'rented', 'expired') then l.slug end,
                        'kind', case when e.item ? 'lodgeId' then 'lodge' else 'product' end,
                        'title', e.item ->> 'title') order by e.n), '[]'::jsonb)
                 from jsonb_array_elements(r.items) with ordinality as e(item, n)
                 left join public.products p on p.id = nullif(e.item ->> 'productId', '')::uuid
                 left join public.lodge_listings l on l.id = nullif(e.item ->> 'lodgeId', '')::uuid) as items
         from public.seller_reviews r
        where r.business_id = $1 and r.removed_at is null ${keyset}
        order by r.created_at desc, r.id desc limit $2`,
      params,
    );
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return { items: page.map(toView), nextCursor: more && last ? encodeKeyset({ t: last.created_at, id: last.id }) : null };
  },

  /** Every review of a store for the admin, removed ones too, with who wrote it and from which order or booking. */
  async listForAdmin(businessId: string, limit: number, cursor: string | undefined): Promise<{ items: AdminReviewView[]; nextCursor: string | null }> {
    const params: unknown[] = [businessId, limit + 1];
    let keyset = '';
    if (cursor) {
      const k = decodeKeyset(cursor);
      params.push(k.t, k.id);
      keyset = 'and (r.created_at, r.id) < ($3::timestamptz, $4::uuid)';
    }
    const { rows } = await db().query<{
      id: string; rating: number; body: string | null; reviewer_name: string; created_at: string; edited_at: Date | null; removed_at: Date | null; removed_reason: string | null;
      items: Array<{ title: string }>; kind: 'order' | 'lodge'; reference: string; reviewer_email: string | null;
    }>(
      `select r.id, r.rating, r.body, r.reviewer_name, r.created_at::text as created_at, r.edited_at, r.removed_at, r.removed_reason, r.items,
              case when r.order_id is not null then 'order' else 'lodge' end as kind,
              coalesce(o.order_number, e.escrow_number) as reference,
              coalesce(o.buyer_email, e.buyer_email)::text as reviewer_email
         from public.seller_reviews r
         left join public.orders o on o.id = r.order_id
         left join public.escrows e on e.id = r.escrow_id
        where r.business_id = $1 ${keyset}
        order by r.created_at desc, r.id desc limit $2`,
      params,
    );
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id, kind: r.kind, reference: r.reference, rating: r.rating, body: r.body, reviewerName: r.reviewer_name, reviewerEmail: r.reviewer_email,
        createdAt: new Date(r.created_at).toISOString(), editedAt: r.edited_at ? r.edited_at.toISOString() : null, titles: r.items.map((i) => i.title),
        removed: r.removed_at ? { at: r.removed_at.toISOString(), reason: r.removed_reason ?? '' } : null,
      })),
      nextCursor: more && last ? encodeKeyset({ t: last.created_at, id: last.id }) : null,
    };
  },
};

function mapSubmit(r: Submitted): SubmitResult {
  if (r.result === 'ok') return { result: 'ok', id: r.id!, average: Number(r.average), count: Number(r.count) };
  return { result: r.result as 'not_found' | 'not_reviewable' | 'already_reviewed' };
}
