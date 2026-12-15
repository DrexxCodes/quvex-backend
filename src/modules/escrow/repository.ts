import type pg from 'pg';
import { orderTotals } from '../../lib/fees.js';
import { escapeLike } from '../../lib/sql.js';
import type { FeeMode } from '../../lib/fees.js';
import { db } from '../../providers/supabase/index.js';
import type { DisputeMessage, DisputeOutcome, DisputeView, EscrowEvent, EscrowHeld, EscrowStatus, RefundStatus } from './types.js';

export interface EscrowRow {
  id: string;
  escrow_number: string;
  listing_id: string | null;
  listing_slug: string | null;
  business_id: string;
  owner_id: string;
  buyer_id: string;
  buyer_email: string;
  payment_id: string;
  payment_reference: string;
  payment_url: string | null;
  payment_status: string;
  status: EscrowStatus;
  title: string;
  cover_url: string | null;
  location_text: string;
  annual_rent_kobo: string;
  caution_fee_kobo: string;
  agency_fee_kobo: string;
  subtotal_kobo: string;
  fee_mode: FeeMode;
  platform_fee_kobo: string;
  service_fee_kobo: string;
  total_kobo: string;
  contact_name: string;
  contact_phone: string;
  release_days: number;
  release_at: Date | null;
  resolution: string | null;
  released_kobo: string;
  refunded_kobo: string;
  refund_status: RefundStatus;
  refund_gateway_id: string | null;
  refund_failure: string | null;
  cancel_reason: string | null;
  paid_at: Date | null;
  disputed_at: Date | null;
  released_at: Date | null;
  resolved_at: Date | null;
  created_at: Date;
  store_name: string;
  badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null;
  username: string;
  agent_phone: string | null;
  agent_whatsapp: string | null;
  logo_url: string | null;
  cursor_text: string;
}

const COLUMNS = `e.id, e.escrow_number, e.listing_id, l.slug as listing_slug, e.business_id, b.owner_id, e.buyer_id, e.buyer_email::text as buyer_email, e.payment_id,
  p.reference as payment_reference, p.authorization_url as payment_url, p.status as payment_status, e.status, e.title, e.cover_url, e.location_text,
  e.annual_rent_kobo::text as annual_rent_kobo, e.caution_fee_kobo::text as caution_fee_kobo, e.agency_fee_kobo::text as agency_fee_kobo, e.subtotal_kobo::text as subtotal_kobo,
  e.fee_mode, e.platform_fee_kobo::text as platform_fee_kobo, e.service_fee_kobo::text as service_fee_kobo, e.total_kobo::text as total_kobo,
  e.contact_name, e.contact_phone, e.release_days, e.release_at, e.resolution, e.released_kobo::text as released_kobo, e.refunded_kobo::text as refunded_kobo,
  e.refund_status, e.refund_gateway_id, e.refund_failure, e.cancel_reason, e.paid_at, e.disputed_at, e.released_at, e.resolved_at, e.created_at,
  b.store_name, b.badge, b.username::text as username, b.contact_phone as agent_phone, b.whatsapp as agent_whatsapp, b.logo_url, e.created_at::text as cursor_text`;
const FROM = `from public.escrows e join public.businesses b on b.id = e.business_id join public.payments p on p.id = e.payment_id left join public.lodge_listings l on l.id = e.listing_id`;

type Q = Pick<pg.Pool, 'query'>;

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

export type StartResult =
  | { ok: true; escrowId: string; paymentId: string; reference: string; totalKobo: number; resumed: false }
  | { ok: false; reason: 'not_found' | 'unavailable' | 'own_listing' | 'taken' | 'reserved' };

export interface StartInput {
  lodgeId: string;
  buyerId: string;
  buyerEmail: string;
  contactName: string;
  contactPhone: string;
  idempotencyKey: string;
  reference: string;
  fees: { feePercentBps: number; feeFlatKobo: number };
  reservationMinutes: number;
  releaseDays: number;
}

export const escrowRepository = {
  /**
   * Opens the escrow and its Paystack payment row in ONE transaction, under a lock on the listing. Rules, in order:
   * the lodge must be live and not past its date; the agent cannot buy their own lodge; nobody else may already have money in escrow
   * for it; and nobody else may be in the middle of paying (a hold of `reservationMinutes`, the same idea as the stock hold on products).
   */
  async start(i: StartInput): Promise<StartResult> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{
        id: string; business_id: string; owner_id: string; title: string; cover_url: string | null; status: string; expired: boolean; business_status: string; fee_mode: FeeMode;
        annual_rent_kobo: string; caution_fee_kobo: string; agency_fee_kobo: string; location_text: string;
      }>(
        `select l.id, l.business_id, b.owner_id, l.title, l.cover_url, l.status, (l.expires_at is not null and l.expires_at <= now()) as expired, b.status::text as business_status, b.fee_mode,
                l.annual_rent_kobo::text as annual_rent_kobo, l.caution_fee_kobo::text as caution_fee_kobo, l.agency_fee_kobo::text as agency_fee_kobo,
                concat_ws(', ', l.zone, l.campus, l.institution, l.state) as location_text
           from public.lodge_listings l join public.businesses b on b.id = l.business_id where l.id = $1 for update of l`,
        [i.lodgeId],
      );
      const l = rows[0];
      if (!l) return { ok: false as const, reason: 'not_found' as const };
      if (l.owner_id === i.buyerId) return { ok: false as const, reason: 'own_listing' as const };
      if (l.business_status === 'banned') return { ok: false as const, reason: 'not_found' as const };
      const taken = await c.query('select 1 from public.escrows where listing_id = $1 and status in (\'held\', \'disputed\', \'released\') limit 1', [l.id]);
      if (taken.rowCount) return { ok: false as const, reason: 'taken' as const };
      if (l.status !== 'active' || l.expired) return { ok: false as const, reason: 'unavailable' as const };
      const reserved = await c.query(
        `select 1 from public.escrows where listing_id = $1 and status = 'pending_payment' and buyer_id <> $2 and created_at > now() - make_interval(mins => $3::int) limit 1`,
        [l.id, i.buyerId, i.reservationMinutes],
      );
      if (reserved.rowCount) return { ok: false as const, reason: 'reserved' as const };

      // one open checkout per buyer and lodge: an older unpaid one is closed before the new one starts
      await c.query(
        `update public.payments set status = 'failed', gateway_status = 'replaced' where status = 'pending' and id in (select payment_id from public.escrows where listing_id = $1 and buyer_id = $2 and status = 'pending_payment')`,
        [l.id, i.buyerId],
      );
      await c.query(`update public.escrows set status = 'cancelled', cancel_reason = 'replaced', cancelled_at = now() where listing_id = $1 and buyer_id = $2 and status = 'pending_payment'`, [l.id, i.buyerId]);

      const subtotal = Number(l.annual_rent_kobo) + Number(l.caution_fee_kobo) + Number(l.agency_fee_kobo);
      const t = orderTotals(subtotal, l.fee_mode, i.fees.feePercentBps, i.fees.feeFlatKobo);
      const pay = await c.query<{ id: string }>(
        `insert into public.payments (reference, purpose, amount_kobo, email, payer_id, business_id) values ($1, 'lodge', $2, $3, $4, $5) returning id`,
        [i.reference, t.totalKobo, i.buyerEmail, i.buyerId, l.business_id],
      );
      const esc = await c.query<{ id: string }>(
        `insert into public.escrows (escrow_number, listing_id, business_id, buyer_id, buyer_email, payment_id, idempotency_key, title, cover_url, location_text, annual_rent_kobo, caution_fee_kobo, agency_fee_kobo,
            subtotal_kobo, fee_mode, platform_fee_kobo, service_fee_kobo, total_kobo, contact_name, contact_phone, terms_accepted_at, release_days)
         values (public.new_escrow_number(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, now(), $20) returning id`,
        [l.id, l.business_id, i.buyerId, i.buyerEmail, pay.rows[0]!.id, i.idempotencyKey, l.title, l.cover_url, l.location_text || 'Location on the listing', l.annual_rent_kobo, l.caution_fee_kobo, l.agency_fee_kobo,
          subtotal, l.fee_mode, t.platformFeeKobo, t.serviceFeeKobo, t.totalKobo, i.contactName, i.contactPhone, i.releaseDays],
      );
      const id = esc.rows[0]!.id;
      await c.query('select public.escrow_log($1, \'created\', $2, $3, \'buyer\')', [id, 'Booking started. Waiting for payment', i.buyerId]);
      return { ok: true as const, escrowId: id, paymentId: pay.rows[0]!.id, reference: i.reference, totalKobo: t.totalKobo, resumed: false as const };
    });
  },

  async setAuthorizationUrl(paymentId: string, url: string): Promise<void> {
    await db().query('update public.payments set authorization_url = $2 where id = $1', [paymentId, url]);
  },

  async get(id: string): Promise<EscrowRow | null> {
    const { rows } = await db().query<EscrowRow>(`select ${COLUMNS} ${FROM} where e.id = $1`, [id]);
    return rows[0] ?? null;
  },

  async findByReference(reference: string): Promise<EscrowRow | null> {
    const { rows } = await db().query<EscrowRow>(`select ${COLUMNS} ${FROM} where p.reference = $1`, [reference]);
    return rows[0] ?? null;
  },

  async findByIdempotencyKey(key: string): Promise<EscrowRow | null> {
    const { rows } = await db().query<EscrowRow>(`select ${COLUMNS} ${FROM} where e.idempotency_key = $1`, [key]);
    return rows[0] ?? null;
  },

  /** Keyset list, newest first. `scope` picks whose escrows: a buyer's, a business's, or the admin queues. */
  async list(
    scope: { kind: 'buyer'; userId: string } | { kind: 'business'; businessId: string; status?: EscrowStatus | undefined } | { kind: 'admin'; queue: 'disputed' | 'held' | 'refunds' | 'history'; q?: string | undefined },
    limit: number,
    cursor: { t: string; id: string } | null,
  ): Promise<{ rows: EscrowRow[]; hasMore: boolean }> {
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const where: string[] = [];
    if (scope.kind === 'buyer') where.push(`e.buyer_id = ${add(scope.userId)}::uuid`, `e.status <> 'pending_payment'`);
    else if (scope.kind === 'business') {
      where.push(`e.business_id = ${add(scope.businessId)}::uuid`, `e.status <> 'pending_payment'`);
      if (scope.status) where.push(`e.status = ${add(scope.status)}::text`);
    } else {
      if (scope.queue === 'disputed') where.push(`e.status = 'disputed'`);
      else if (scope.queue === 'held') where.push(`e.status = 'held'`);
      else if (scope.queue === 'refunds') where.push(`e.refund_status in ('pending', 'processing', 'failed')`);
      else where.push(`e.status in ('released', 'refunded')`);
      const q = scope.q?.trim();
      if (q) {
        const like = add(`%${escapeLike(q)}%`);
        where.push(`(e.escrow_number ilike ${like} escape '\\' or e.buyer_email::text ilike ${like} escape '\\')`);
      }
    }
    if (cursor) where.push(`(e.created_at, e.id) < (${add(cursor.t)}::timestamptz, ${add(cursor.id)}::uuid)`);
    const lim = add(limit + 1);
    const { rows } = await db().query<EscrowRow>(`select ${COLUMNS} ${FROM} where ${where.join(' and ')} order by e.created_at desc, e.id desc limit ${lim}`, params);
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
  },

  async counts(scope: { businessId: string } | { admin: true }): Promise<Record<string, number>> {
    const { rows } = await db().query<{ k: string; n: number }>(
      'businessId' in scope
        ? `select status as k, count(*)::int as n from public.escrows where business_id = $1 and status <> 'pending_payment' group by status`
        : `select k, n from (
             select 'disputed' as k, count(*)::int as n from public.escrows where status = 'disputed'
             union all select 'held', count(*)::int from public.escrows where status = 'held'
             union all select 'refunds', count(*)::int from public.escrows where refund_status in ('pending', 'processing', 'failed')) x`,
      'businessId' in scope ? [scope.businessId] : [],
    );
    const out: Record<string, number> = {};
    for (const r of rows) out[r.k] = r.n;
    return out;
  },

  async events(escrowId: string): Promise<EscrowEvent[]> {
    const { rows } = await db().query<{ id: string; kind: string; message: string; actor_role: string | null; created_at: Date }>(
      'select id, kind, message, actor_role, created_at from public.escrow_events where escrow_id = $1 order by created_at, id',
      [escrowId],
    );
    return rows.map((r) => ({ id: r.id, kind: r.kind, message: r.message, actorRole: r.actor_role, createdAt: r.created_at.toISOString() }));
  },

  /** The current dispute (open first, else the latest) with its whole thread. */
  async dispute(escrowId: string): Promise<DisputeView | null> {
    const { rows } = await db().query<{
      id: string; status: DisputeView['status']; opened_by_role: 'buyer' | 'seller'; reason: string; outcome: DisputeOutcome | null; refund_kobo: string; resolution_note: string | null; created_at: Date; resolved_at: Date | null;
    }>(
      `select id, status, opened_by_role, reason, outcome, refund_kobo::text as refund_kobo, resolution_note, created_at, resolved_at from public.disputes
        where escrow_id = $1 order by (status = 'open') desc, created_at desc limit 1`,
      [escrowId],
    );
    const d = rows[0];
    if (!d) return null;
    const m = await db().query<{ id: string; author_role: DisputeMessage['authorRole']; body: string; photos: string[]; created_at: Date }>(
      'select id, author_role, body, photos, created_at from public.dispute_messages where dispute_id = $1 order by created_at, id',
      [d.id],
    );
    return {
      id: d.id, status: d.status, openedByRole: d.opened_by_role, reason: d.reason, outcome: d.outcome, refundKobo: Number(d.refund_kobo), resolutionNote: d.resolution_note,
      createdAt: d.created_at.toISOString(), resolvedAt: d.resolved_at ? d.resolved_at.toISOString() : null,
      messages: m.rows.map((r) => ({ id: r.id, authorRole: r.author_role, body: r.body, photos: r.photos, createdAt: r.created_at.toISOString() })),
    };
  },

  // ----------------------------------------------------------------------------- state changes (SQL functions do the locking)
  async fund(id: string): Promise<'funded' | 'already' | 'listing_taken' | 'missing'> {
    const { rows } = await db().query<{ r: 'funded' | 'already' | 'listing_taken' | 'missing' }>('select public.fund_escrow($1) as r', [id]);
    return rows[0]!.r;
  },

  async release(id: string, resolution: 'buyer_confirmed' | 'auto_release', actor: string | null, role: 'buyer' | 'system'): Promise<'released' | 'noop' | 'not_found'> {
    const { rows } = await db().query<{ r: 'released' | 'noop' | 'not_found' }>('select public.release_escrow($1, $2, $3, $4, null) as r', [id, resolution, actor, role]);
    return rows[0]!.r;
  },

  /** Raises `not_open` (message) when the money is not held any more. */
  async openDispute(id: string, actor: string, role: 'buyer' | 'seller', reason: string, photos: string[]): Promise<string> {
    const { rows } = await db().query<{ id: string }>('select public.open_escrow_dispute($1, $2, $3, $4, $5::text[]) as id', [id, actor, role, reason, photos]);
    return rows[0]!.id;
  },

  async withdrawDispute(id: string, actor: string, role: 'buyer' | 'seller'): Promise<string> {
    const { rows } = await db().query<{ r: string }>('select public.withdraw_escrow_dispute($1, $2, $3) as r', [id, actor, role]);
    return rows[0]!.r;
  },

  /** Adds a note to the open dispute. False when there is no open dispute any more. */
  async addMessage(escrowId: string, authorId: string, role: 'buyer' | 'seller' | 'admin', body: string, photos: string[]): Promise<boolean> {
    const { rowCount } = await db().query(
      `insert into public.dispute_messages (dispute_id, author_id, author_role, body, photos)
       select d.id, $2, $3, $4, $5::text[] from public.disputes d where d.escrow_id = $1 and d.status = 'open'`,
      [escrowId, authorId, role, body, photos],
    );
    return (rowCount ?? 0) > 0;
  },

  async resolve(id: string, outcome: DisputeOutcome, refundKobo: number | null, admin: string, note: string | null, q: Q = db()): Promise<{ result: 'resolved' | 'released' | 'noop' | 'not_found'; refundKobo: number }> {
    const { rows } = await q.query<{ r: { result: 'resolved' | 'released' | 'noop' | 'not_found'; refundKobo: number } }>('select public.resolve_escrow_dispute($1, $2, $3, $4, $5) as r', [id, outcome, refundKobo, admin, note]);
    return rows[0]!.r;
  },

  async cancelPending(id: string, reason: string): Promise<boolean> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ payment_id: string }>(
        `update public.escrows set status = 'cancelled', cancel_reason = $2, cancelled_at = now() where id = $1 and status = 'pending_payment' returning payment_id`,
        [id, reason],
      );
      if (!rows[0]) return false;
      await c.query(`update public.payments set status = 'failed', gateway_status = $2 where id = $1 and status = 'pending'`, [rows[0].payment_id, reason]);
      await c.query('select public.escrow_log($1, \'cancelled\', $2, null, \'system\')', [id, 'The payment did not go through, so the booking was closed']);
      return true;
    });
  },

  // ----------------------------------------------------------------------------- refunds to the buyer
  /** A buyer who paid for a lodge someone else took first is owed everything back. Marks it for refund once. */
  async markTakenForRefund(id: string): Promise<void> {
    await db().query(
      `update public.escrows set refunded_kobo = total_kobo, refund_status = 'pending'
        where id = $1 and status = 'cancelled' and cancel_reason = 'listing_taken_after_payment' and refund_status = 'none'`,
      [id],
    );
  },

  /** Only one caller wins the claim, so a refund can never be sent twice. */
  async claimRefund(id: string): Promise<{ reference: string; amountKobo: number; number: string } | null> {
    const { rows } = await db().query<{ reference: string; amount: string; number: string }>(
      `update public.escrows e set refund_status = 'processing', refund_failure = null
         from public.payments p where e.id = $1 and p.id = e.payment_id and e.refund_status in ('pending', 'failed') and e.refunded_kobo > 0
       returning p.reference, e.refunded_kobo::text as amount, e.escrow_number as number`,
      [id],
    );
    return rows[0] ? { reference: rows[0].reference, amountKobo: Number(rows[0].amount), number: rows[0].number } : null;
  },

  async setRefundGateway(id: string, gatewayId: string): Promise<void> {
    await db().query('update public.escrows set refund_gateway_id = $2 where id = $1', [id, gatewayId || null]);
  },

  async failRefund(id: string, reason: string): Promise<void> {
    await db().query(`update public.escrows set refund_status = 'failed', refund_failure = left($2, 300) where id = $1 and refund_status = 'processing'`, [id, reason]);
    await db().query('select public.escrow_log($1, \'refund_failed\', $2, null, \'system\')', [id, 'The refund could not be sent. Quvex will retry it']);
  },

  async finishRefund(id: string): Promise<boolean> {
    const { rows } = await db().query<{ ok: boolean }>('select public.finish_escrow_refund($1) as ok', [id]);
    return rows[0]!.ok;
  },

  /** The escrow whose refund Paystack is talking about: by its refund id, else by the payment reference. */
  async findProcessingRefund(f: { gatewayRefundId?: string | undefined; paymentReference?: string | undefined }): Promise<string | null> {
    const { rows } = await db().query<{ id: string }>(
      `select e.id from public.escrows e join public.payments p on p.id = e.payment_id
        where e.refund_status = 'processing' and (($1::text is not null and e.refund_gateway_id = $1) or ($2::text is not null and p.reference = $2)) limit 1`,
      [f.gatewayRefundId ?? null, f.paymentReference ?? null],
    );
    return rows[0]?.id ?? null;
  },

  // ----------------------------------------------------------------------------- job queries
  async dueForRelease(limit: number): Promise<string[]> {
    const { rows } = await db().query<{ id: string }>(`select id from public.escrows where status = 'held' and release_at <= now() order by release_at limit $1`, [limit]);
    return rows.map((r) => r.id);
  },

  async stalePending(olderThanMinutes: number, limit = 50): Promise<Array<{ id: string; reference: string }>> {
    const { rows } = await db().query<{ id: string; reference: string }>(
      `select e.id, p.reference from public.escrows e join public.payments p on p.id = e.payment_id
        where e.status = 'pending_payment' and e.created_at < now() - make_interval(mins => $1::int) order by e.created_at limit $2`,
      [olderThanMinutes, limit],
    );
    return rows;
  },

  /** Decided refunds that were never sent (the server stopped in between). */
  async refundsNotSent(olderThanMinutes: number, limit = 20): Promise<string[]> {
    const { rows } = await db().query<{ id: string }>(
      `select id from public.escrows where refund_status = 'pending' and updated_at < now() - make_interval(mins => $1::int) order by updated_at limit $2`,
      [olderThanMinutes, limit],
    );
    return rows.map((r) => r.id);
  },

  async expireListings(): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.expire_lodge_listings() as n');
    return rows[0]?.n ?? 0;
  },

  /** One cheap aggregate over the (small) set of live escrows. Seller scope is net of the platform fee, admin scope is what buyers paid. */
  async heldTotals(scope: { businessId: string } | { admin: true }): Promise<EscrowHeld> {
    const seller = 'businessId' in scope;
    const amount = seller ? '(total_kobo - platform_fee_kobo)' : 'total_kobo';
    const { rows } = await db().query<{ held: string; disputed: string; held_n: number; disputed_n: number; next_release: Date | null }>(
      `select coalesce(sum(${amount}) filter (where status = 'held'), 0)::text as held,
              coalesce(sum(${amount}) filter (where status = 'disputed'), 0)::text as disputed,
              (count(*) filter (where status = 'held'))::int as held_n,
              (count(*) filter (where status = 'disputed'))::int as disputed_n,
              min(release_at) filter (where status = 'held') as next_release
         from public.escrows
        where status in ('held', 'disputed')${seller ? ' and business_id = $1' : ''}`,
      seller ? [scope.businessId] : [],
    );
    const r = rows[0];
    return { heldKobo: Number(r?.held ?? 0), disputedKobo: Number(r?.disputed ?? 0), heldCount: r?.held_n ?? 0, disputedCount: r?.disputed_n ?? 0, nextReleaseAt: r?.next_release ? r.next_release.toISOString() : null };
  },

  async adminCounts(): Promise<{ disputed: number; held: number; refunds: number; pendingLodges: number }> {
    const c = await this.counts({ admin: true });
    const { rows } = await db().query<{ n: number }>(`select count(*)::int as n from public.lodge_listings where status = 'pending_review'`);
    return { disputed: c.disputed ?? 0, held: c.held ?? 0, refunds: c.refunds ?? 0, pendingLodges: rows[0]?.n ?? 0 };
  },
};
