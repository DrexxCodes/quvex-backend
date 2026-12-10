import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import { FREEZE_SELECT, toFreeze } from './repository.js';
import type { FreezeRow } from './types.js';

const n = (v: unknown) => Number(v ?? 0);
type Actor = { id: string; email: string };

export type NewFreeze =
  | { scope: 'seller_day'; businessId: string; day: string; reason: string }
  | { scope: 'global_day'; day: string; reason: string }
  | { scope: 'payout_date'; dateFrom: string; dateTo: string; reason: string };

export const walletAdminRepository = {
  async createFreeze(f: NewFreeze, actor: Actor): Promise<FreezeRow | null> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ id: string }>(
        `insert into public.payout_freezes (scope, business_id, day, date_from, date_to, reason, created_by)
         values ($1, $2, $3::date, $4::date, $5::date, $6, $7) returning id`,
        [f.scope, 'businessId' in f ? f.businessId : null, 'day' in f ? f.day : null, 'dateFrom' in f ? f.dateFrom : null, 'dateTo' in f ? f.dateTo : null, f.reason, actor.id],
      );
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'payout.freeze', entityType: 'payout_freeze', entityId: rows[0]!.id, details: f }, client);
      await client.query('commit');
      return (await this.freeze(rows[0]!.id)) ?? null;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      if ((err as { code?: string }).code === '23503') return null; // that seller does not exist
      throw err;
    } finally {
      client.release();
    }
  },

  async freeze(id: string): Promise<FreezeRow | undefined> {
    const { rows } = await db().query(`${FREEZE_SELECT} where f.id = $1`, [id]);
    return rows[0] ? toFreeze(rows[0]) : undefined;
  },

  async lift(id: string, reason: string | null, actor: Actor): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rowCount } = await client.query('update public.payout_freezes set lifted_at = now(), lifted_by = $2, lift_reason = $3 where id = $1 and lifted_at is null', [id, actor.id, reason]);
      if (!rowCount) {
        await client.query('rollback');
        return false;
      }
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'payout.unfreeze', entityType: 'payout_freeze', entityId: id, details: { reason } }, client);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async listFreezes(state: 'active' | 'lifted' | 'all'): Promise<FreezeRow[]> {
    const where = state === 'active' ? 'where f.lifted_at is null' : state === 'lifted' ? 'where f.lifted_at is not null' : '';
    const { rows } = await db().query(`${FREEZE_SELECT} ${where} order by f.created_at desc limit 200`);
    return rows.map(toFreeze);
  },

  async summary() {
    const { rows } = await db().query(
      `select
         (select coalesce(sum(balance_kobo), 0) from public.wallets)::text as owed,
         (select count(*) from public.withdrawals where status = 'pending_approval')::int as pending_count,
         (select coalesce(sum(payout_kobo), 0) from public.withdrawals where status = 'pending_approval')::text as pending_kobo,
         (select count(*) from public.withdrawals where status = 'processing')::int as processing_count,
         (select coalesce(-sum(amount_kobo), 0) from public.ledger_entries where kind in ('platform_fee', 'refund_fee_reversal'))::text as platform_fees,
         (select coalesce(sum(amount_kobo), 0) from public.ledger_entries where kind = 'upload_fee')::text as upload_fees,
         (select coalesce(sum(amount_kobo), 0) from public.ledger_entries where kind in ('payout_fee_cost', 'payout_fee_cost_reversal'))::text as payout_fee_net`,
    );
    const r = rows[0];
    return { owedToSellersKobo: n(r.owed), pendingApprovalCount: r.pending_count as number, pendingApprovalKobo: n(r.pending_kobo), processingCount: r.processing_count as number, platformFeesKobo: n(r.platform_fees), uploadFeesKobo: n(r.upload_fees), payoutFeeNetKobo: n(r.payout_fee_net) };
  },

  async ledger(filter: { kind?: string | undefined; businessId?: string | undefined }, limit: number, cursor: string | undefined) {
    const params: unknown[] = [filter.kind ?? null, filter.businessId ?? null, limit + 1];
    let keyset = '';
    if (cursor) {
      const k = decodeKeyset(cursor);
      params.push(k.t, k.id);
      keyset = 'and (l.created_at, l.id) < ($4::timestamptz, $5::uuid)';
    }
    const { rows } = await db().query(
      `select l.id, l.kind, l.amount_kobo::text, b.store_name, coalesce(o.order_number, e.escrow_number) as order_number, l.note, l.sale_day::text as sale_day, l.available_at, l.created_at, l.created_at::text as created_at_text
         from public.ledger_entries l left join public.businesses b on b.id = l.business_id left join public.orders o on o.id = l.order_id left join public.escrows e on e.id = l.escrow_id
        where ($1::text is null or l.kind = $1) and ($2::uuid is null or l.business_id = $2) ${keyset}
        order by l.created_at desc, l.id desc limit $3`,
      params,
    );
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({ id: r.id as string, kind: r.kind as string, amountKobo: n(r.amount_kobo), storeName: (r.store_name as string | null) ?? null, orderNumber: (r.order_number as string | null) ?? null, note: (r.note as string | null) ?? null, saleDay: (r.sale_day as string | null) ?? null, availableAt: (r.available_at as Date).toISOString(), createdAt: (r.created_at as Date).toISOString() })),
      nextCursor: more && last ? encodeKeyset({ t: last.created_at_text, id: last.id }) : null,
    };
  },
};
