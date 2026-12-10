import type pg from 'pg';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import type { FeeTier } from '../../lib/payout-fee.js';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { Balances, BankAccount, DayTotals, FeeConfig, FreezeRow, FreezeScope, WithdrawalRow, WithdrawalStatus } from './types.js';

const n = (v: unknown) => Number(v ?? 0);
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const dateText = (d: Date | string | null) => (d === null ? null : typeof d === 'string' ? d : d.toISOString().slice(0, 10));

/** pg returns `date` columns as local-midnight Dates; cast to text in SQL so a day never shifts. */
const DAY = (col: string) => `${col}::text`;

export const walletRepository = {
  // -------------------------------------------------------------------------------- calendar and balances
  async dayTotals(businessId: string, from: string, to: string): Promise<DayTotals[]> {
    const { rows } = await db().query(
      `select ${DAY('day')} as day, orders, gross_kobo::text, fees_kobo::text, refunds_kobo::text, net_kobo::text, withdrawable_kobo::text, pending_kobo::text, held_kobo::text, withdrawn_kobo::text, unlocks_at
         from public.wallet_day_totals($1, $2::date, $3::date)`,
      [businessId, from, to],
    );
    return rows.map((r) => ({
      day: r.day, orders: r.orders, grossKobo: n(r.gross_kobo), feesKobo: n(r.fees_kobo), refundsKobo: n(r.refunds_kobo), netKobo: n(r.net_kobo),
      withdrawableKobo: n(r.withdrawable_kobo), pendingKobo: n(r.pending_kobo), heldKobo: n(r.held_kobo), withdrawnKobo: n(r.withdrawn_kobo), unlocksAt: iso(r.unlocks_at),
    }));
  },

  async balances(businessId: string): Promise<Balances> {
    const { rows } = await db().query(
      `select withdrawable_kobo::text, pending_kobo::text, held_kobo::text, withdrawn_kobo::text, available_ledger_kobo::text, balance_kobo::text from public.wallet_balances($1)`,
      [businessId],
    );
    const r = rows[0] ?? {};
    return { withdrawableKobo: n(r.withdrawable_kobo), pendingKobo: n(r.pending_kobo), heldKobo: n(r.held_kobo), withdrawnKobo: n(r.withdrawn_kobo), availableKobo: n(r.available_ledger_kobo), balanceKobo: n(r.balance_kobo) };
  },

  /** The orders behind one sale day, each with its net for that day (sale minus fee minus refunds). */
  async dayOrders(businessId: string, day: string) {
    const { rows } = await db().query<{ order_id: string; order_number: string; buyer_email: string; status: string; net: string; available_at: Date; withdrawn: boolean; lodge: boolean; last: Date }>(
      `select o.id as order_id, o.order_number, o.buyer_email::text, o.status::text, sum(l.amount_kobo)::text as net, max(l.available_at) as available_at,
              bool_and(exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active)) as withdrawn, false as lodge, max(l.created_at) as last
         from public.ledger_entries l join public.orders o on o.id = l.order_id
        where l.business_id = $1 and l.sale_day = $2::date and l.kind in ('sale', 'platform_fee', 'refund', 'refund_fee_reversal')
        group by o.id, o.order_number, o.buyer_email, o.status
       union all
       select e.id, e.escrow_number, e.buyer_email::text, e.status, sum(l.amount_kobo)::text, max(l.available_at),
              bool_and(exists (select 1 from public.withdrawal_items wi where wi.ledger_entry_id = l.id and wi.active)), true, max(l.created_at)
         from public.ledger_entries l join public.escrows e on e.id = l.escrow_id
        where l.business_id = $1 and l.sale_day = $2::date and l.kind in ('sale', 'platform_fee')
        group by e.id, e.escrow_number, e.buyer_email, e.status
        order by last desc`,
      [businessId, day],
    );
    return rows.map((r) => ({ orderId: r.order_id, orderNumber: r.order_number, buyerEmail: r.buyer_email, netKobo: n(r.net), status: r.status, availableAt: r.available_at.toISOString(), withdrawn: r.withdrawn, kind: r.lodge ? ('lodge' as const) : ('order' as const) }));
  },

  // -------------------------------------------------------------------------------- freezes
  /** Active freezes that touch this seller in a window: their own days, global days, and payout-date ranges that overlap it. */
  async freezesInWindow(businessId: string, from: string, to: string): Promise<FreezeRow[]> {
    const { rows } = await db().query(
      `${FREEZE_SELECT} where f.lifted_at is null and (
          (f.scope = 'seller_day' and f.business_id = $1 and f.day between $2::date and $3::date)
       or (f.scope = 'global_day' and f.day between $2::date and $3::date)
       or (f.scope = 'payout_date' and f.date_from <= $3::date and f.date_to >= $2::date)) order by f.created_at desc`,
      [businessId, from, to],
    );
    return rows.map(toFreeze);
  },

  async activeFreeze(businessId: string, day: string, today: string): Promise<{ scope: FreezeScope; reason: string; dateTo: string | null } | null> {
    const { rows } = await db().query<{ scope: FreezeScope; reason: string; date_to: string | null }>(
      `select scope, reason, ${DAY('date_to')} as date_to from public.active_freeze($1, $2::date, $3::date)`,
      [businessId, day, today],
    );
    return rows[0] ? { scope: rows[0].scope, reason: rows[0].reason, dateTo: rows[0].date_to } : null;
  },

  // -------------------------------------------------------------------------------- banks and accounts
  async cachedBanks(maxAgeHours: number): Promise<Array<{ name: string; code: string }> | null> {
    const { rows } = await db().query<{ banks: Array<{ name: string; code: string }> }>(
      `select banks from public.bank_list_cache where id = 1 and fetched_at > now() - make_interval(hours => $1)`,
      [maxAgeHours],
    );
    return rows[0]?.banks ?? null;
  },

  async staleBanks(): Promise<Array<{ name: string; code: string }> | null> {
    const { rows } = await db().query<{ banks: Array<{ name: string; code: string }> }>('select banks from public.bank_list_cache where id = 1');
    return rows[0]?.banks ?? null;
  },

  async saveBanks(banks: Array<{ name: string; code: string }>): Promise<void> {
    await db().query(
      `insert into public.bank_list_cache (id, banks, fetched_at) values (1, $1::jsonb, now())
       on conflict (id) do update set banks = excluded.banks, fetched_at = excluded.fetched_at`,
      [JSON.stringify(banks)],
    );
  },

  async accounts(businessId: string): Promise<BankAccount[]> {
    const { rows } = await db().query(
      'select id, bank_code, bank_name, account_number, account_name, recipient_code from public.bank_accounts where business_id = $1 order by created_at desc limit 20',
      [businessId],
    );
    return rows.map(toAccount);
  },

  async findAccount(businessId: string, bankCode: string, accountNumber: string): Promise<BankAccount | null> {
    const { rows } = await db().query(
      'select id, bank_code, bank_name, account_number, account_name, recipient_code from public.bank_accounts where business_id = $1 and bank_code = $2 and account_number = $3',
      [businessId, bankCode, accountNumber],
    );
    return rows[0] ? toAccount(rows[0]) : null;
  },

  async saveAccount(businessId: string, a: { bankCode: string; bankName: string; accountNumber: string; accountName: string; recipientCode: string | null }): Promise<void> {
    await db().query(
      `insert into public.bank_accounts (business_id, bank_code, bank_name, account_number, account_name, recipient_code) values ($1, $2, $3, $4, $5, $6)
       on conflict (business_id, bank_code, account_number) do update set account_name = excluded.account_name, bank_name = excluded.bank_name,
         recipient_code = coalesce(excluded.recipient_code, public.bank_accounts.recipient_code)`,
      [businessId, a.bankCode, a.bankName, a.accountNumber, a.accountName, a.recipientCode],
    );
  },

  async deleteAccount(businessId: string, id: string): Promise<boolean> {
    const { rowCount } = await db().query('delete from public.bank_accounts where id = $1 and business_id = $2', [id, businessId]);
    return (rowCount ?? 0) > 0;
  },

  // -------------------------------------------------------------------------------- withdrawals
  /**
   * Calls create_withdrawal (one transaction, seller wallet locked). Postgres errors with a known message are turned into a result
   * so the service can answer with the right status; anything else is thrown.
   */
  async createWithdrawal(p: {
    businessId: string; day: string; expectedKobo: number; idempotencyKey: string; minKobo: number; feeKobo: number; feePayer: 'platform' | 'seller';
    bank: { code: string; name: string; accountNumber: string; accountName: string; recipientCode: string | null }; reference: string; status: 'processing' | 'pending_approval'; requestedBy: string;
  }): Promise<{ ok: true; id: string; replay: boolean } | { ok: false; reason: 'nothing_to_withdraw' | 'amount_changed' | 'below_minimum' | 'balance_negative' | 'fee_too_high'; detail: string | null }> {
    try {
      const { rows } = await db().query<{ r: { id: string; replay: boolean } }>(
        `select public.create_withdrawal($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) as r`,
        [p.businessId, p.day, p.expectedKobo, p.idempotencyKey, p.minKobo, p.feeKobo, p.feePayer, p.bank.code, p.bank.name, p.bank.accountNumber, p.bank.accountName, p.bank.recipientCode, p.reference, p.status, p.requestedBy],
      );
      return { ok: true, id: rows[0]!.r.id, replay: rows[0]!.r.replay };
    } catch (err) {
      const e = err as { message?: string; detail?: string; code?: string };
      const known = ['nothing_to_withdraw', 'amount_changed', 'below_minimum', 'balance_negative', 'fee_too_high'] as const;
      const hit = known.find((k) => k === e.message);
      if (hit) return { ok: false, reason: hit, detail: e.detail ?? null };
      // two requests with the same key racing past the first check: the unique key wins, so look the first one up
      if (e.code === '23505') {
        const again = await db().query<{ id: string }>('select id from public.withdrawals where business_id = $1 and idempotency_key = $2', [p.businessId, p.idempotencyKey]);
        if (again.rows[0]) return { ok: true, id: again.rows[0].id, replay: true };
      }
      throw err;
    }
  },

  async withdrawal(id: string): Promise<WithdrawalRow | null> {
    const { rows } = await db().query(`${WITHDRAWAL_SELECT} where w.id = $1`, [id]);
    return rows[0] ? toWithdrawal(rows[0]) : null;
  },

  async withdrawalByKey(businessId: string, key: string): Promise<WithdrawalRow | null> {
    const { rows } = await db().query(`${WITHDRAWAL_SELECT} where w.business_id = $1 and w.idempotency_key = $2`, [businessId, key]);
    return rows[0] ? toWithdrawal(rows[0]) : null;
  },

  async withdrawalByReference(reference: string): Promise<WithdrawalRow | null> {
    const { rows } = await db().query(`${WITHDRAWAL_SELECT} where w.reference = $1`, [reference]);
    return rows[0] ? toWithdrawal(rows[0]) : null;
  },

  async withdrawalsForDay(businessId: string, day: string): Promise<WithdrawalRow[]> {
    const { rows } = await db().query(`${WITHDRAWAL_SELECT} where w.business_id = $1 and w.sale_day = $2::date order by w.created_at desc`, [businessId, day]);
    return rows.map(toWithdrawal);
  },

  async listWithdrawals(filter: { businessId?: string; statuses?: WithdrawalStatus[] }, limit: number, cursor: string | undefined): Promise<{ rows: WithdrawalRow[]; nextCursor: string | null }> {
    const params: unknown[] = [filter.businessId ?? null, filter.statuses ?? null, limit + 1];
    let keyset = '';
    if (cursor) {
      const k = decodeKeyset(cursor);
      params.push(k.t, k.id);
      keyset = 'and (w.created_at, w.id) < ($4::timestamptz, $5::uuid)';
    }
    const { rows } = await db().query(
      `${WITHDRAWAL_SELECT} where ($1::uuid is null or w.business_id = $1) and ($2::text[] is null or w.status = any($2)) ${keyset} order by w.created_at desc, w.id desc limit $3`,
      params,
    );
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return { rows: page.map(toWithdrawal), nextCursor: more && last ? encodeKeyset({ t: last.created_at_text, id: last.id }) : null };
  },

  /** pending_approval -> processing in one statement, so two admins cannot both approve. */
  async approve(id: string, adminId: string): Promise<boolean> {
    const { rowCount } = await db().query(
      `update public.withdrawals set status = 'processing', decided_by = $2, decided_at = now() where id = $1 and status = 'pending_approval'`,
      [id, adminId],
    );
    return (rowCount ?? 0) > 0;
  },

  async setTransfer(id: string, transferCode: string | null, recipientCode: string | null): Promise<void> {
    await db().query(
      'update public.withdrawals set transfer_code = coalesce($2, transfer_code), recipient_code = coalesce($3, recipient_code) where id = $1',
      [id, transferCode, recipientCode],
    );
  },

  async markSuccess(id: string, transferCode: string | null): Promise<boolean> {
    const { rowCount } = await db().query(
      `update public.withdrawals set status = 'success', completed_at = now(), failure_reason = null, transfer_code = coalesce($2, transfer_code) where id = $1 and status = 'processing'`,
      [id, transferCode],
    );
    return (rowCount ?? 0) > 0;
  },

  async reverse(id: string, status: 'failed' | 'reversed' | 'rejected', reason: string): Promise<boolean> {
    const { rows } = await db().query<{ ok: boolean }>('select public.reverse_withdrawal($1, $2, $3) as ok', [id, status, reason]);
    return rows[0]?.ok ?? false;
  },

  /** Transfers that were started but never confirmed: the reconcile job asks Paystack about them. */
  async staleProcessing(minutes: number, limit = 30): Promise<WithdrawalRow[]> {
    const { rows } = await db().query(`${WITHDRAWAL_SELECT} where w.status = 'processing' and w.updated_at < now() - make_interval(mins => $1) order by w.created_at limit $2`, [minutes, limit]);
    return rows.map(toWithdrawal);
  },

  // -------------------------------------------------------------------------------- fees
  async feeConfig(): Promise<FeeConfig> {
    const [tiers, cfg] = await Promise.all([
      db().query<{ min_kobo: string; max_kobo: string | null; fee_kobo: string }>('select min_kobo::text, max_kobo::text, fee_kobo::text from public.payout_fee_tiers order by min_kobo'),
      db().query<{ flat_override_kobo: string | null }>('select flat_override_kobo::text from public.payout_fee_config where id = 1'),
    ]);
    return {
      tiers: tiers.rows.map((t): FeeTier => ({ minKobo: n(t.min_kobo), maxKobo: t.max_kobo === null ? null : n(t.max_kobo), feeKobo: n(t.fee_kobo) })),
      flatOverrideKobo: cfg.rows[0]?.flat_override_kobo == null ? null : n(cfg.rows[0].flat_override_kobo),
    };
  },

  async saveFeeConfig(cfg: FeeConfig, actor: { id: string; email: string }): Promise<void> {
    const client = await db().connect();
    try {
      await client.query('begin');
      await client.query('delete from public.payout_fee_tiers');
      for (const t of cfg.tiers) await client.query('insert into public.payout_fee_tiers (min_kobo, max_kobo, fee_kobo) values ($1, $2, $3)', [t.minKobo, t.maxKobo, t.feeKobo]);
      await client.query('update public.payout_fee_config set flat_override_kobo = $1, updated_by = $2, updated_at = now() where id = 1', [cfg.flatOverrideKobo, actor.id]);
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'payout.fees_update', entityType: 'payout_fee_tiers', details: { tiers: cfg.tiers, flatOverrideKobo: cfg.flatOverrideKobo } }, client);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  // -------------------------------------------------------------------------------- store fee mode
  async setFeeMode(businessId: string, feeMode: 'absorb' | 'pass'): Promise<void> {
    await db().query('update public.businesses set fee_mode = $2 where id = $1', [businessId, feeMode]);
  },
  async feeMode(businessId: string): Promise<'absorb' | 'pass'> {
    const { rows } = await db().query<{ fee_mode: 'absorb' | 'pass' }>('select fee_mode from public.businesses where id = $1', [businessId]);
    return rows[0]?.fee_mode ?? 'absorb';
  },
};

export type Queryable = Pick<pg.Pool, 'query'>;

const FREEZE_SELECT = `
  select f.id, f.scope, f.business_id, b.store_name, ${DAY('f.day')} as day, ${DAY('f.date_from')} as date_from, ${DAY('f.date_to')} as date_to,
         f.reason, f.created_at, f.lifted_at, f.lift_reason
    from public.payout_freezes f left join public.businesses b on b.id = f.business_id`;

function toFreeze(r: Record<string, unknown>): FreezeRow {
  return {
    id: r.id as string, scope: r.scope as FreezeScope, businessId: (r.business_id as string | null) ?? null, storeName: (r.store_name as string | null) ?? null,
    day: (r.day as string | null) ?? null, dateFrom: (r.date_from as string | null) ?? null, dateTo: (r.date_to as string | null) ?? null, reason: r.reason as string,
    createdAt: (r.created_at as Date).toISOString(), liftedAt: iso((r.lifted_at as Date | null) ?? null), liftReason: (r.lift_reason as string | null) ?? null,
  };
}

const toAccount = (r: Record<string, unknown>): BankAccount => ({
  id: r.id as string, bankCode: r.bank_code as string, bankName: r.bank_name as string, accountNumber: r.account_number as string, accountName: r.account_name as string, recipientCode: (r.recipient_code as string | null) ?? null,
});

const WITHDRAWAL_SELECT = `
  select w.id, w.business_id, b.store_name, ${DAY('w.sale_day')} as sale_day, w.amount_kobo::text, w.fee_kobo::text, w.fee_payer, w.payout_kobo::text, w.status,
         w.bank_code, w.bank_name, w.account_number, w.account_name, w.recipient_code, w.reference, w.failure_reason, w.created_at, w.completed_at, w.created_at::text as created_at_text
    from public.withdrawals w join public.businesses b on b.id = w.business_id`;

function toWithdrawal(r: Record<string, unknown>): WithdrawalRow {
  return {
    id: r.id as string, businessId: r.business_id as string, storeName: r.store_name as string, saleDay: r.sale_day as string, amountKobo: n(r.amount_kobo), feeKobo: n(r.fee_kobo),
    feePayer: r.fee_payer as 'platform' | 'seller', payoutKobo: n(r.payout_kobo), status: r.status as WithdrawalStatus, bankCode: r.bank_code as string, bankName: r.bank_name as string,
    accountNumber: r.account_number as string, accountName: r.account_name as string, recipientCode: (r.recipient_code as string | null) ?? null, reference: r.reference as string,
    failureReason: (r.failure_reason as string | null) ?? null, createdAt: (r.created_at as Date).toISOString(), completedAt: iso((r.completed_at as Date | null) ?? null),
  };
}

export { dateText, toFreeze, FREEZE_SELECT };
