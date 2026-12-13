import { db } from '../../providers/supabase/index.js';

export interface SessionRow {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastActiveAt: string;
}

/** Login sessions live in Supabase Auth. Everything goes through the SQL functions in 046_devices.sql, scoped to one user id. */
export const devicesRepository = {
  async sessions(userId: string): Promise<SessionRow[]> {
    const { rows } = await db().query<{ id: string; user_agent: string | null; ip: string | null; created_at: Date; last_active_at: Date }>('select * from public.list_user_sessions($1)', [userId]);
    return rows.map((r) => ({ id: r.id, userAgent: r.user_agent, ip: r.ip, createdAt: r.created_at.toISOString(), lastActiveAt: r.last_active_at.toISOString() }));
  },

  async revoke(userId: string, sessionId: string): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.revoke_user_session($1, $2) as n', [userId, sessionId]);
    return rows[0]?.n ?? 0;
  },

  async revokeOthers(userId: string, keepSessionId: string): Promise<number> {
    const { rows } = await db().query<{ n: number }>('select public.revoke_other_sessions($1, $2) as n', [userId, keepSessionId]);
    return rows[0]?.n ?? 0;
  },
};
