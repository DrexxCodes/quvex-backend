import { isUniqueViolation } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import { addDays, lagosDay } from '../../lib/lagos.js';
import { lastDays } from './rules.js';
import type { AdminCodeDetail, AdminCodeRow, AdminSignupRow, ClaimStatus, DayCount, MyReferrals } from './types.js';

type Cursor = { t: string; id: string } | null;

interface CodeRow {
  id: string;
  code: string;
  uses: number;
  created_at: Date;
  cursor_text: string;
  owner_id: string;
  owner_name: string | null;
  owner_email: string;
}

const codeRow = (r: CodeRow): AdminCodeRow & { cursorText: string } => ({
  id: r.id,
  code: r.code,
  uses: r.uses,
  createdAt: r.created_at.toISOString(),
  cursorText: r.cursor_text,
  owner: { id: r.owner_id, fullName: r.owner_name, email: r.owner_email },
});

const CODE_SELECT = `select c.id, c.code, c.uses, c.created_at, c.created_at::text as cursor_text,
         p.id as owner_id, p.full_name as owner_name, p.email::text as owner_email
    from public.referral_codes c join public.profiles p on p.id = c.user_id`;

async function seriesFor(userId: string): Promise<DayCount[]> {
  const today = lagosDay();
  const { rows } = await db().query<{ day: string; signups: number }>(
    'select day::text as day, signups from public.referral_daily where referrer_id = $1 and day between $2::date and $3::date',
    [userId, addDays(today, -6), today],
  );
  return lastDays(rows, 7, today);
}

export const referralsRepository = {
  async mine(userId: string): Promise<MyReferrals> {
    const [code, stats, last7] = await Promise.all([
      db().query<{ code: string }>('select code from public.referral_codes where user_id = $1', [userId]),
      db().query<{ total_referrals: number }>('select total_referrals from public.referral_stats where user_id = $1', [userId]),
      seriesFor(userId),
    ]);
    return { code: code.rows[0]?.code ?? null, total: stats.rows[0]?.total_referrals ?? 0, last7 };
  },

  /** One code per person. Returns the existing one when there is one. `null` after the retries means the code space collided too often. */
  async ensureCode(userId: string, candidates: () => string): Promise<{ code: string; created: boolean } | null> {
    const existing = await db().query<{ code: string }>('select code from public.referral_codes where user_id = $1', [userId]);
    if (existing.rows[0]) return { code: existing.rows[0].code, created: false };
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = candidates();
      try {
        const { rows } = await db().query<{ code: string }>(
          'insert into public.referral_codes (user_id, code) values ($1, $2) on conflict (user_id) do nothing returning code',
          [userId, code],
        );
        if (rows[0]) return { code: rows[0].code, created: true };
        // lost a race with another tab of the same person: return the winner
        const again = await db().query<{ code: string }>('select code from public.referral_codes where user_id = $1', [userId]);
        if (again.rows[0]) return { code: again.rows[0].code, created: false };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err; // the random code was taken: draw again
      }
    }
    return null;
  },

  async codeExists(code: string): Promise<boolean> {
    const { rowCount } = await db().query('select 1 from public.referral_codes where code = $1', [code]);
    return (rowCount ?? 0) > 0;
  },

  async claim(userId: string, code: string): Promise<ClaimStatus> {
    const { rows } = await db().query<{ status: ClaimStatus }>('select public.referral_claim($1, $2) as status', [userId, code]);
    return rows[0]!.status;
  },

  // ------------------------------------------------------------------------------------------------ admin
  async adminCodes(limit: number, cursor: Cursor): Promise<{ rows: Array<AdminCodeRow & { cursorText: string }>; hasMore: boolean }> {
    const params: unknown[] = [];
    let where = '';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      where = 'where (c.created_at, c.id) < ($1::timestamptz, $2::uuid)';
    }
    params.push(limit + 1);
    const { rows } = await db().query<CodeRow>(`${CODE_SELECT} ${where} order by c.created_at desc, c.id desc limit $${params.length}`, params);
    return { hasMore: rows.length > limit, rows: rows.slice(0, limit).map(codeRow) };
  },

  async adminCode(id: string): Promise<AdminCodeDetail | null> {
    const { rows } = await db().query<CodeRow>(`${CODE_SELECT} where c.id = $1`, [id]);
    const r = rows[0];
    if (!r) return null;
    const [stats, last7] = await Promise.all([
      db().query<{ total_referrals: number }>('select total_referrals from public.referral_stats where user_id = $1', [r.owner_id]),
      seriesFor(r.owner_id),
    ]);
    const { cursorText: _cursorText, ...base } = codeRow(r);
    return { ...base, allTime: stats.rows[0]?.total_referrals ?? 0, last7 };
  },

  async adminSignups(codeId: string, limit: number, cursor: Cursor): Promise<{ rows: Array<AdminSignupRow & { cursorText: string }>; hasMore: boolean }> {
    const params: unknown[] = [codeId];
    let where = '';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      where = 'and (r.created_at, r.id) < ($2::timestamptz, $3::uuid)';
    }
    params.push(limit + 1);
    const { rows } = await db().query<{ id: string; full_name: string | null; email: string; counted_at: Date | null; created_at: Date; cursor_text: string }>(
      `select r.id, p.full_name, p.email::text as email, r.counted_at, r.created_at, r.created_at::text as cursor_text
         from public.referrals r join public.profiles p on p.id = r.referred_id
        where r.code_id = $1 ${where}
        order by r.created_at desc, r.id desc limit $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > limit,
      rows: rows.slice(0, limit).map((r) => ({ id: r.id, fullName: r.full_name, email: r.email, status: r.counted_at ? 'counted' : 'pending', joinedAt: r.created_at.toISOString(), cursorText: r.cursor_text })),
    };
  },
};
