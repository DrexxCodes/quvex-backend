import { escapeLike } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { Cursor } from './cursor.js';
import { approvedStatus } from './publish-rules.js';
import type { BusinessStatus } from '../auth/types.js';
import type { ProductStatus } from './types.js';

export interface ReviewBusiness {
  id: string;
  storeName: string;
  username: string;
  status: BusinessStatus;
  kind: 'merchant' | 'lodge_agent' | 'student';
  logoUrl: string | null;
}

export interface QueueItem {
  id: string;
  title: string;
  coverUrl: string | null;
  priceKobo: number | null;
  categoryName: string | null;
  submittedAt: string;
  business: ReviewBusiness;
}

interface QueueRow {
  id: string;
  title: string;
  cover_url: string | null;
  price_kobo: string | null;
  category_name: string | null;
  submitted_at: Date;
  cursor_value: string;
  business_id: string;
  store_name: string;
  username: string;
  business_status: BusinessStatus;
  kind: ReviewBusiness['kind'];
  logo_url: string | null;
}

const toBusiness = (r: Pick<QueueRow, 'business_id' | 'store_name' | 'username' | 'business_status' | 'kind' | 'logo_url'>): ReviewBusiness => ({
  id: r.business_id,
  storeName: r.store_name,
  username: r.username,
  status: r.business_status,
  kind: r.kind,
  logoUrl: r.logo_url,
});

export type Decision = { kind: 'approve' } | { kind: 'reject'; reason: string };
export type DecisionResult = { ok: true; status: ProductStatus; title: string; businessId: string } | { ok: false };

export const adminProductsRepository = {
  /** Products waiting for review, oldest first. */
  async listPending(limit: number, cursor: Cursor | null, q?: string): Promise<{ rows: Array<QueueItem & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where = [`p.status = 'pending_review'`];
    if (cursor) where.push(`(p.submitted_at, p.id) > (${add(cursor.v)}::timestamptz, ${add(cursor.id)}::uuid)`);
    const term = q?.trim().toLowerCase().replace(/^@/, '');
    if (term) {
      const like = add(`%${escapeLike(term)}%`);
      where.push(`(lower(p.title) like ${like} escape '\\' or b.username::text like ${like} escape '\\')`);
    }
    const lim = add(limit + 1);

    const { rows } = await db().query<QueueRow>(
      `select p.id, p.title, p.cover_url, p.price_kobo::text as price_kobo, c.name as category_name, p.submitted_at, p.submitted_at::text as cursor_value,
              b.id as business_id, b.store_name, b.username::text as username, b.status as business_status, b.kind, b.logo_url
         from public.products p
         join public.businesses b on b.id = p.business_id
         left join public.categories c on c.id = p.category_id
        where ${where.join(' and ')}
        order by p.submitted_at asc, p.id asc
        limit ${lim}`,
      params,
    );
    const hasMore = rows.length > limit;
    return {
      hasMore,
      rows: (hasMore ? rows.slice(0, limit) : rows).map((r) => ({
        id: r.id,
        title: r.title,
        coverUrl: r.cover_url,
        priceKobo: r.price_kobo === null ? null : Number(r.price_kobo),
        categoryName: r.category_name,
        submittedAt: r.submitted_at.toISOString(),
        business: toBusiness(r),
        cursorValue: r.cursor_value,
      })),
    };
  },

  async countPending(): Promise<number> {
    const { rows } = await db().query<{ n: number }>(`select count(*)::int as n from public.products where status = 'pending_review'`);
    return rows[0]!.n;
  },

  async businessOf(productId: string): Promise<ReviewBusiness | null> {
    const { rows } = await db().query<QueueRow>(
      `select b.id as business_id, b.store_name, b.username::text as username, b.status as business_status, b.kind, b.logo_url
         from public.products p join public.businesses b on b.id = p.business_id where p.id = $1`,
      [productId],
    );
    return rows[0] ? toBusiness(rows[0]) : null;
  },

  /**
   * Approve or reject, only while the product is still waiting (compare and set), together with its audit row.
   * `ok: false` means someone else decided first or the seller withdrew it.
   */
  async decide(id: string, decision: Decision, actor: { id: string; email: string }): Promise<DecisionResult> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows: cur } = await client.query<{ track_quantity: boolean; stock_quantity: number | null }>(
        `select track_quantity, stock_quantity from public.products where id = $1 and status = 'pending_review' for update`,
        [id],
      );
      if (!cur[0]) {
        await client.query('rollback');
        return { ok: false };
      }
      const to: ProductStatus = decision.kind === 'approve' ? approvedStatus({ trackQuantity: cur[0].track_quantity, stockQuantity: cur[0].stock_quantity }) : 'rejected';
      const { rows } = await client.query<{ title: string; business_id: string }>(
        `update public.products
            set status = $2::public.product_status,
                published_at = case when $2 in ('active', 'sold_out') then coalesce(published_at, now()) else published_at end,
                rejection_reason = $3, reviewed_at = now(), reviewed_by = $4
          where id = $1 returning title, business_id`,
        [id, to, decision.kind === 'reject' ? decision.reason : null, actor.id],
      );
      await auditRepository.record(
        {
          actorId: actor.id,
          actorEmail: actor.email,
          action: decision.kind === 'approve' ? 'product.approve' : 'product.reject',
          entityType: 'product',
          entityId: id,
          details: { title: rows[0]!.title, businessId: rows[0]!.business_id, ...(decision.kind === 'reject' ? { reason: decision.reason } : {}) },
        },
        client,
      );
      await client.query('commit');
      return { ok: true, status: to, title: rows[0]!.title, businessId: rows[0]!.business_id };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
