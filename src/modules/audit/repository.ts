import type pg from 'pg';
import { db } from '../../providers/supabase/index.js';

type Queryable = Pick<pg.Pool, 'query'>;

export interface AuditEntry {
  actorId: string | null;
  actorEmail?: string | null;
  /** dotted, lowercase: `settings.update`, `product.approve` */
  action: string;
  entityType: string;
  entityId?: string | null;
  /** Never put secrets here. */
  details?: Record<string, unknown>;
}

/** Writes one audit row. Pass the transaction client to make the log part of the change it describes. */
export const auditRepository = {
  async record(entry: AuditEntry, q: Queryable = db()): Promise<void> {
    await q.query(
      'insert into public.audit_logs (actor_id, actor_email, action, entity_type, entity_id, details) values ($1, $2, $3, $4, $5, $6::jsonb)',
      [entry.actorId, entry.actorEmail ?? null, entry.action, entry.entityType, entry.entityId ?? null, JSON.stringify(entry.details ?? {})],
    );
  },
};
