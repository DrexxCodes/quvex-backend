import type pg from 'pg';
import type { Keyset } from '../../lib/keyset.js';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { UserProfile, UserReferral, UserStore, WithdrawalRow } from './types.js';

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

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface Target {
  id: string;
  email: string;
  role: 'user' | 'seller' | 'admin';
  isSuper: boolean;
  disabledAt: Date | null;
}

export const usersRepository = {
  async target(id: string): Promise<Target | null> {
    const { rows } = await db().query<{ id: string; email: string; role: Target['role']; is_super: boolean | null; disabled_at: Date | null }>(
      'select p.id, p.email::text as email, p.role, m.is_super, p.disabled_at from public.profiles p left join public.admin_members m on m.user_id = p.id where p.id = $1',
      [id],
    );
    const r = rows[0];
    return r ? { id: r.id, email: r.email, role: r.role, isSuper: r.is_super === true, disabledAt: r.disabled_at } : null;
  },

  async profileByEmail(email: string): Promise<UserProfile | null> {
    const { rows } = await db().query<{
      id: string; email: string; full_name: string | null; phone: string | null; role: UserProfile['role']; badge: string | null; location: string | null; created_at: Date;
      email_confirmed_at: Date | null; last_sign_in_at: Date | null; providers: string[] | null; orders_placed: number; disabled_at: Date | null; disabled_reason: string | null;
      is_super: boolean | null; member_active: boolean | null; scopes: number | null;
    }>(
      `select p.id, p.email::text as email, p.full_name, p.phone, p.role, p.badge, l.name as location, p.created_at, u.email_confirmed_at, u.last_sign_in_at,
              (select array_agg(x) from jsonb_array_elements_text(coalesce(u.raw_app_meta_data -> 'providers', '[]'::jsonb)) x) as providers,
              (select count(*)::int from public.orders o where o.buyer_id = p.id) as orders_placed,
              p.disabled_at, p.disabled_reason, m.is_super, m.active as member_active,
              (select count(*)::int from public.admin_scopes s where s.user_id = p.id) as scopes
         from public.profiles p
         left join public.locations l on l.id = p.location_id
         left join auth.users u on u.id = p.id
         left join public.admin_members m on m.user_id = p.id
        where p.email = $1`,
      [email],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id, email: r.email, fullName: r.full_name, phone: r.phone, role: r.role, badge: r.badge, location: r.location, joinedAt: r.created_at.toISOString(),
      emailConfirmedAt: iso(r.email_confirmed_at), lastSignInAt: iso(r.last_sign_in_at), signInMethods: r.providers ?? [], ordersPlaced: r.orders_placed,
      disabledAt: iso(r.disabled_at), disabledReason: r.disabled_reason,
      admin: r.role === 'admin' ? { isSuper: r.is_super === true, active: r.member_active !== false, scopes: r.scopes ?? 0 } : null,
    };
  },

  async referral(userId: string): Promise<UserReferral> {
    const { rows } = await db().query<{ code: string | null; uses: number | null; total: number | null; ref_email: string | null; counted: boolean | null }>(
      `select (select code from public.referral_codes where user_id = $1) as code,
              (select uses from public.referral_codes where user_id = $1) as uses,
              (select total_referrals from public.referral_stats where user_id = $1) as total,
              (select rp.email::text from public.referrals r join public.profiles rp on rp.id = r.referrer_id where r.referred_id = $1) as ref_email,
              (select r.counted_at is not null from public.referrals r where r.referred_id = $1) as counted`,
      [userId],
    );
    const r = rows[0];
    return { code: r?.code ?? null, codeUses: r?.uses ?? 0, allTime: r?.total ?? 0, referredBy: r?.ref_email ? { email: r.ref_email, counted: r.counted === true } : null };
  },

  async store(userId: string): Promise<UserStore | null> {
    const { rows } = await db().query<{
      id: string; store_name: string; username: string; kind: string; status: string; status_reason: string | null; suspended_until: Date | null; contact_phone: string; created_at: Date;
      products: number; orders_received: number; withdrawals: number; paid_out: string | null;
    }>(
      `select b.id, b.store_name, b.username::text as username, b.kind, b.status, b.status_reason, b.suspended_until, b.contact_phone, b.created_at,
              (select count(*)::int from public.products p where p.business_id = b.id) as products,
              (select count(*)::int from public.orders o where o.business_id = b.id) as orders_received,
              (select count(*)::int from public.withdrawals w where w.business_id = b.id) as withdrawals,
              (select coalesce(sum(w.payout_kobo), 0)::text from public.withdrawals w where w.business_id = b.id and w.status = 'success') as paid_out
         from public.businesses b where b.owner_id = $1`,
      [userId],
    );
    const r = rows[0];
    return r
      ? { id: r.id, storeName: r.store_name, username: r.username, kind: r.kind, status: r.status, statusReason: r.status_reason, suspendedUntil: iso(r.suspended_until), contactPhone: r.contact_phone,
          createdAt: r.created_at.toISOString(), products: r.products, ordersReceived: r.orders_received, withdrawals: r.withdrawals, paidOutKobo: Number(r.paid_out ?? 0) }
      : null;
  },

  /** The store owner's withdrawals, newest first. Account numbers are cut to the last four digits here, so they never leave the database whole. */
  async withdrawals(userId: string, limit: number, cursor: Keyset | null): Promise<{ rows: Array<WithdrawalRow & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [userId];
    let cur = '';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      cur = 'and (w.created_at, w.id) < ($2::timestamptz, $3::uuid)';
    }
    params.push(limit + 1);
    const { rows } = await db().query<{
      id: string; sale_day: Date | string; amount_kobo: string; fee_kobo: string; payout_kobo: string; status: string; bank_name: string; last4: string; failure_reason: string | null;
      created_at: Date; completed_at: Date | null; cursor_value: string;
    }>(
      `select w.id, w.sale_day::text as sale_day, w.amount_kobo::text, w.fee_kobo::text, w.payout_kobo::text, w.status, w.bank_name, right(w.account_number, 4) as last4,
              w.failure_reason, w.created_at, w.completed_at, w.created_at::text as cursor_value
         from public.withdrawals w join public.businesses b on b.id = w.business_id
        where b.owner_id = $1 ${cur}
        order by w.created_at desc, w.id desc limit $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > limit,
      rows: rows.slice(0, limit).map((r) => ({
        id: r.id, saleDay: String(r.sale_day), amountKobo: Number(r.amount_kobo), feeKobo: Number(r.fee_kobo), payoutKobo: Number(r.payout_kobo), status: r.status, bankName: r.bank_name,
        accountLast4: r.last4, failureReason: r.failure_reason, createdAt: r.created_at.toISOString(), completedAt: iso(r.completed_at), cursorValue: r.cursor_value,
      })),
    };
  },

  /** Switch the account off or on, and write the audit row in the same transaction. */
  async setDisabled(target: Target, admin: { id: string; email: string | null }, reason: string | null): Promise<void> {
    await inTransaction(async (c) => {
      await c.query('update public.profiles set disabled_at = case when $2::boolean then now() else null end, disabled_reason = $3 where id = $1', [target.id, reason !== null, reason]);
      await auditRepository.record(
        { actorId: admin.id, actorEmail: admin.email, action: reason !== null ? 'user.disable' : 'user.enable', entityType: 'user', entityId: target.id, details: { email: target.email, ...(reason !== null ? { reason } : {}) } },
        c,
      );
    });
  },

  async recordReset(target: Target, admin: { id: string; email: string | null }): Promise<void> {
    await auditRepository.record({ actorId: admin.id, actorEmail: admin.email, action: 'user.password_reset', entityType: 'user', entityId: target.id, details: { email: target.email } });
  },
};
