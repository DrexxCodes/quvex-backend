import { db } from '../../providers/supabase/index.js';
import { auditRepository } from '../audit/repository.js';
import { settingKey } from './registry.js';
import type { PlatformSettings, SettingField } from './registry.js';

export interface SettingRow {
  key: string;
  value: unknown;
}

export const settingsRepository = {
  async getAll(): Promise<SettingRow[]> {
    const { rows } = await db().query<SettingRow>('select key, value from public.platform_settings');
    return rows;
  },

  /** Writes the changed settings and the audit row in one transaction. */
  async update(
    patch: Partial<PlatformSettings>,
    changes: Record<string, { from: unknown; to: unknown }>,
    actor: { id: string; email: string },
  ): Promise<void> {
    const client = await db().connect();
    try {
      await client.query('begin');
      for (const [field, value] of Object.entries(patch) as Array<[SettingField, unknown]>) {
        await client.query(
          `insert into public.platform_settings (key, value, updated_by) values ($1, $2::jsonb, $3)
           on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by`,
          [settingKey(field), JSON.stringify(value), actor.id],
        );
      }
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'settings.update', entityType: 'platform_settings', details: { changes } }, client);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
