import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';

export type Scope = 'pin' | 'reset';
export interface Lock {
  failures: number;
  lockedUntil: Date | null;
}

/** Tables here are readable only by the backend connection (see 028_pin_security.sql). */
export const pinRepository = {
  async owner(businessId: string): Promise<{ id: string; email: string } | null> {
    const { rows } = await db().query<{ id: string; email: string }>('select p.id, p.email::text as email from public.businesses b join public.profiles p on p.id = b.owner_id where b.id = $1', [businessId]);
    return rows[0] ?? null;
  },

  async pin(businessId: string): Promise<{ hash: string; length: 4 | 6 } | null> {
    const { rows } = await db().query<{ pin_hash: string; pin_length: 4 | 6 }>('select pin_hash, pin_length from public.transaction_pins where business_id = $1', [businessId]);
    return rows[0] ? { hash: rows[0].pin_hash, length: rows[0].pin_length } : null;
  },

  async questionsOf(businessId: string): Promise<Array<{ id: string; question: string; answerHash: string }>> {
    const { rows } = await db().query<{ id: string; question: string; answer_hash: string }>(
      `select q.id, q.question, a.answer_hash from public.user_security_answers a join public.security_questions q on q.id = a.question_id where a.business_id = $1 order by q.sort_order, q.id`,
      [businessId],
    );
    return rows.map((r) => ({ id: r.id, question: r.question, answerHash: r.answer_hash }));
  },

  async activeQuestions(): Promise<Array<{ id: string; question: string }>> {
    const { rows } = await db().query<{ id: string; question: string }>('select id, question from public.security_questions where active order by sort_order, question');
    return rows;
  },

  async activeQuestionIds(ids: string[]): Promise<string[]> {
    const { rows } = await db().query<{ id: string }>('select id from public.security_questions where active and id = any($1::uuid[])', [ids]);
    return rows.map((r) => r.id);
  },

  /** First-time setup: PIN and the three answers in one transaction. False when a PIN already exists (setup cannot overwrite it). */
  async setup(businessId: string, pinHash: string, length: 4 | 6, answers: Array<{ questionId: string; answerHash: string }>, actor: { id: string; email: string }): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const ins = await client.query('insert into public.transaction_pins (business_id, pin_hash, pin_length) values ($1, $2, $3) on conflict do nothing', [businessId, pinHash, length]);
      if (!ins.rowCount) {
        await client.query('rollback');
        return false;
      }
      await client.query('delete from public.user_security_answers where business_id = $1', [businessId]);
      for (const a of answers) await client.query('insert into public.user_security_answers (business_id, question_id, answer_hash) values ($1, $2, $3)', [businessId, a.questionId, a.answerHash]);
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'wallet.pin_set', entityType: 'business', entityId: businessId, details: { pinLength: length } }, client);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async changePin(businessId: string, pinHash: string, length: 4 | 6, action: 'wallet.pin_change' | 'wallet.pin_reset', actor: { id: string; email: string }): Promise<void> {
    const client = await db().connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into public.transaction_pins (business_id, pin_hash, pin_length) values ($1, $2, $3)
         on conflict (business_id) do update set pin_hash = excluded.pin_hash, pin_length = excluded.pin_length, set_at = now()`,
        [businessId, pinHash, length],
      );
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action, entityType: 'business', entityId: businessId, details: { pinLength: length } }, client);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  // ------------------------------------------------------------------------------ attempts and lockout
  async lock(businessId: string, scope: Scope): Promise<Lock> {
    const { rows } = await db().query<{ failures: number; locked_until: Date | null }>('select failures, locked_until from public.pin_attempts where business_id = $1 and scope = $2', [businessId, scope]);
    const r = rows[0];
    return { failures: r?.failures ?? 0, lockedUntil: r?.locked_until && r.locked_until.getTime() > Date.now() ? r.locked_until : null };
  },

  async recordFailure(businessId: string, scope: Scope, max: number, lockMinutes: number): Promise<Lock> {
    const { rows } = await db().query<{ failures: number; locked_until: Date | null }>('select failures, locked_until from public.pin_record_failure($1, $2, $3, $4)', [businessId, scope, max, lockMinutes]);
    const r = rows[0]!;
    return { failures: r.failures, lockedUntil: r.locked_until && r.locked_until.getTime() > Date.now() ? r.locked_until : null };
  },

  /** A correct entry resets the run of wrong ones, but never ends a lock that is already running. */
  async clearFailures(businessId: string, scope: Scope): Promise<void> {
    await db().query(`update public.pin_attempts set failures = 0, updated_at = now() where business_id = $1 and scope = $2 and (locked_until is null or locked_until <= now())`, [businessId, scope]);
  },

  /** Admin: lift every lock for a seller. */
  async unlock(businessId: string, actor: { id: string; email: string }, reason: string): Promise<void> {
    const client = await db().connect();
    try {
      await client.query('begin');
      await client.query('delete from public.pin_attempts where business_id = $1', [businessId]);
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'wallet.pin_unlock', entityType: 'business', entityId: businessId, details: { reason } }, client);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  // ------------------------------------------------------------------------------ reset links
  async createResetToken(businessId: string, tokenHash: string, minutes: number): Promise<void> {
    await db().query(`update public.pin_reset_tokens set used_at = now() where business_id = $1 and used_at is null`, [businessId]); // only the newest link works
    await db().query(`insert into public.pin_reset_tokens (business_id, token_hash, expires_at) values ($1, $2, now() + make_interval(mins => $3))`, [businessId, tokenHash, minutes]);
  },

  /** Marks the link used when it is this store's, unused and not expired. One statement: a link works once. */
  async consumeResetToken(tokenHash: string, businessId: string): Promise<boolean> {
    const r = await db().query(
      `update public.pin_reset_tokens set used_at = now() where token_hash = $1 and business_id = $2 and used_at is null and expires_at > now()`,
      [tokenHash, businessId],
    );
    return (r.rowCount ?? 0) > 0;
  },

  /** Hides this person's reset notifications and wipes the token from their link, so a spent or replaced link is not left lying in the list. */
  async hideResetNotifications(userId: string): Promise<void> {
    await db().query(`update public.notifications set hidden_at = now(), link = null where user_id = $1 and kind = 'pin_reset' and hidden_at is null`, [userId]);
  },

  // ------------------------------------------------------------------------------ admin
  async allQuestions(): Promise<Array<{ id: string; question: string; active: boolean; sortOrder: number }>> {
    const { rows } = await db().query<{ id: string; question: string; active: boolean; sort_order: number }>('select id, question, active, sort_order from public.security_questions order by sort_order, question');
    return rows.map((r) => ({ id: r.id, question: r.question, active: r.active, sortOrder: r.sort_order }));
  },

  async addQuestion(question: string, actor: { id: string; email: string }): Promise<void> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ id: string }>(
        `insert into public.security_questions (question, sort_order) values ($1, coalesce((select max(sort_order) from public.security_questions), 0) + 10) returning id`,
        [question],
      );
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'wallet.question_add', entityType: 'security_question', entityId: rows[0]!.id, details: { question } }, client);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async patchQuestion(id: string, patch: { question?: string | undefined; active?: boolean | undefined; sortOrder?: number | undefined }, actor: { id: string; email: string }): Promise<boolean> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rowCount } = await client.query(
        `update public.security_questions set question = coalesce($2, question), active = coalesce($3, active), sort_order = coalesce($4, sort_order) where id = $1`,
        [id, patch.question ?? null, patch.active ?? null, patch.sortOrder ?? null],
      );
      if (!rowCount) {
        await client.query('rollback');
        return false;
      }
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'wallet.question_update', entityType: 'security_question', entityId: id, details: patch }, client);
      await client.query('commit');
      return true;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  async searchSellers(q: string, limit = 20) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const { rows } = await db().query(
      `select b.id, b.store_name, b.username::text as username, b.status::text as status, coalesce(w.balance_kobo, 0)::text as balance,
              (p.business_id is not null) as pin_set,
              (select locked_until from public.pin_attempts a where a.business_id = b.id and a.scope = 'pin' and a.locked_until > now()) as pin_locked_until,
              (select locked_until from public.pin_attempts a where a.business_id = b.id and a.scope = 'reset' and a.locked_until > now()) as reset_locked_until
         from public.businesses b
         left join public.wallets w on w.business_id = b.id
         left join public.transaction_pins p on p.business_id = b.id
        where $1 = '%%' or b.store_name ilike $1 escape '\\' or b.username::text ilike $1 escape '\\'
        order by b.store_name limit $2`,
      [like, limit],
    );
    return rows.map((r) => ({
      id: r.id as string, storeName: r.store_name as string, username: r.username as string, status: r.status as string, balanceKobo: Number(r.balance), pinSet: r.pin_set as boolean,
      pinLockedUntil: r.pin_locked_until ? (r.pin_locked_until as Date).toISOString() : null, resetLockedUntil: r.reset_locked_until ? (r.reset_locked_until as Date).toISOString() : null,
    }));
  },
};
