import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import type { SecretName } from './types.js';

export interface SecretMeta {
  name: string;
  hint: string;
  updatedAt: Date;
}

/** Encrypted platform secrets. Only the backend's own connection can read this table (see 016_platform_secrets.sql). */
export const secretsRepository = {
  async has(name: SecretName): Promise<boolean> {
    const { rowCount } = await db().query('select 1 from public.platform_secrets where name = $1', [name]);
    return (rowCount ?? 0) > 0;
  },

  async meta(): Promise<SecretMeta[]> {
    const { rows } = await db().query<{ name: string; hint: string; updated_at: Date }>('select name, hint, updated_at from public.platform_secrets');
    return rows.map((r) => ({ name: r.name, hint: r.hint, updatedAt: r.updated_at }));
  },

  async getCiphertext(name: SecretName): Promise<string | null> {
    const { rows } = await db().query<{ ciphertext: string }>('select ciphertext from public.platform_secrets where name = $1', [name]);
    return rows[0]?.ciphertext ?? null;
  },

  /** Saves the given secrets and the audit row (names and mode only, never values) in one transaction. */
  async upsertMany(
    entries: Array<{ name: SecretName; ciphertext: string; hint: string }>,
    actor: { id: string; email: string },
    audit: Record<string, unknown>,
  ): Promise<void> {
    const client = await db().connect();
    try {
      await client.query('begin');
      for (const e of entries) {
        await client.query(
          `insert into public.platform_secrets (name, ciphertext, hint, updated_by) values ($1, $2, $3, $4)
           on conflict (name) do update set ciphertext = excluded.ciphertext, hint = excluded.hint, updated_by = excluded.updated_by`,
          [e.name, e.ciphertext, e.hint, actor.id],
        );
      }
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'paystack.keys_update', entityType: 'platform_secrets', details: audit }, client);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
