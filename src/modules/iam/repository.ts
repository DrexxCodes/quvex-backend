import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import { ALL_SCOPES } from './scopes.js';
import type { TeamMember } from './types.js';

interface MemberRow {
  user_id: string;
  email: string;
  full_name: string | null;
  is_super: boolean;
  active: boolean;
  scopes: string[];
  added_by_email: string | null;
  created_at: Date;
}

const SELECT = `
  select m.user_id, p.email::text as email, p.full_name, m.is_super, m.active, m.created_at,
         coalesce((select array_agg(s.scope order by s.scope) from public.admin_scopes s where s.user_id = m.user_id), '{}') as scopes,
         (select a.email::text from public.profiles a where a.id = m.added_by) as added_by_email
    from public.admin_members m
    join public.profiles p on p.id = m.user_id`;

const toMember = (r: MemberRow): TeamMember => ({
  userId: r.user_id,
  email: r.email,
  fullName: r.full_name,
  isSuper: r.is_super,
  active: r.active,
  scopes: r.is_super ? [...ALL_SCOPES] : r.scopes,
  addedByEmail: r.added_by_email,
  createdAt: r.created_at.toISOString(),
});

type Queryable = Pick<pg.Pool, 'query'>;

export type AddResult = { ok: true; member: TeamMember } | { ok: false; reason: 'not_found' | 'not_a_buyer' | 'already_admin' };

export const iamRepository = {
  async list(): Promise<TeamMember[]> {
    const { rows } = await db().query<MemberRow>(`${SELECT} order by m.is_super desc, m.created_at asc, m.user_id limit 500`);
    return rows.map(toMember);
  },

  async get(userId: string, q: Queryable = db()): Promise<TeamMember | null> {
    const { rows } = await q.query<MemberRow>(`${SELECT} where m.user_id = $1`, [userId]);
    return rows[0] ? toMember(rows[0]) : null;
  },

  /** Turns an existing buyer account into an admin with these scopes. The profile trigger creates the member row. */
  async add(actor: { id: string; email: string }, email: string, scopes: string[]): Promise<AddResult> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ id: string; role: string }>('select id, role from public.profiles where email = $1 for update', [email]);
      const p = rows[0];
      if (!p) {
        await client.query('rollback');
        return { ok: false, reason: 'not_found' };
      }
      if (p.role === 'admin') {
        await client.query('rollback');
        return { ok: false, reason: 'already_admin' };
      }
      // A store owner would be left with a store they can no longer open, so only plain buyer accounts can join.
      if (p.role !== 'user') {
        await client.query('rollback');
        return { ok: false, reason: 'not_a_buyer' };
      }
      await client.query(`update public.profiles set role = 'admin' where id = $1`, [p.id]);
      await client.query('update public.admin_members set added_by = $2 where user_id = $1', [p.id, actor.id]);
      if (scopes.length) {
        await client.query('insert into public.admin_scopes (user_id, scope, granted_by) select $1, s, $3 from unnest($2::text[]) as s on conflict do nothing', [p.id, scopes, actor.id]);
      }
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'team.add', entityType: 'admin', entityId: p.id, details: { email, scopes } }, client);
      await client.query('commit');
      return { ok: true, member: (await this.get(p.id))! };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  /** Replaces the scope set and/or the active flag in one transaction, with the audit row. Rules are checked by the service before this. */
  async update(actor: { id: string; email: string }, userId: string, patch: { scopes?: string[]; active?: boolean }, audit: Record<string, unknown>): Promise<TeamMember | null> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rowCount } = await client.query('select 1 from public.admin_members where user_id = $1 for update', [userId]);
      if (!rowCount) {
        await client.query('rollback');
        return null;
      }
      if (patch.scopes) {
        await client.query('delete from public.admin_scopes where user_id = $1 and not (scope = any($2::text[]))', [userId, patch.scopes]);
        await client.query('insert into public.admin_scopes (user_id, scope, granted_by) select $1, s, $3 from unnest($2::text[]) as s on conflict do nothing', [userId, patch.scopes, actor.id]);
      }
      if (patch.active !== undefined) await client.query('update public.admin_members set active = $2 where user_id = $1', [userId, patch.active]);
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'team.update', entityType: 'admin', entityId: userId, details: audit }, client);
      await client.query('commit');
      return await this.get(userId);
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  /** Back to a plain buyer account. The profile trigger removes the member row and its scopes. */
  async remove(actor: { id: string; email: string }, userId: string): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rowCount } = await client.query(`update public.profiles set role = 'user' where id = $1 and role = 'admin'`, [userId]);
      if (!rowCount) {
        await client.query('rollback');
        return false;
      }
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'team.remove', entityType: 'admin', entityId: userId }, client);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
