import { db } from '../../providers/supabase/index.js';

export interface WebhookEvent {
  id: string;
  event_type: string;
  reference: string | null;
  payload: { event: string; data: Record<string, unknown> };
  status: 'received' | 'processed' | 'failed' | 'ignored';
  attempts: number;
}

export const MAX_ATTEMPTS = 8;

export const webhooksRepository = {
  /** Stores the delivery. Returns null when this exact body was already stored (Paystack retried it). */
  async store(eventId: string, type: string, reference: string | null, payload: unknown): Promise<string | null> {
    const { rows } = await db().query<{ id: string }>(
      `insert into public.webhook_events (event_id, event_type, reference, payload) values ($1, $2, $3, $4::jsonb)
       on conflict (event_id) do nothing returning id`,
      [eventId, type.slice(0, 80), reference, JSON.stringify(payload)],
    );
    return rows[0]?.id ?? null;
  },

  /** Takes one event for processing: only while it is received or failed, so two workers never run the same one. */
  async claim(id: string): Promise<WebhookEvent | null> {
    const { rows } = await db().query<WebhookEvent>(
      `update public.webhook_events set attempts = attempts + 1
        where id = $1 and status in ('received', 'failed') and attempts < $2
        returning id, event_type, reference, payload, status, attempts`,
      [id, MAX_ATTEMPTS],
    );
    return rows[0] ?? null;
  },

  async finish(id: string, status: 'processed' | 'ignored'): Promise<void> {
    await db().query(`update public.webhook_events set status = $2, processed_at = now(), last_error = null where id = $1`, [id, status]);
  },

  async fail(id: string, error: string): Promise<void> {
    await db().query(`update public.webhook_events set status = 'failed', last_error = $2 where id = $1`, [id, error.slice(0, 500)]);
  },

  /** Events a job should retry: not finished, older than a minute (so a live delivery is not raced), under the attempt limit. */
  async retryable(limit: number): Promise<string[]> {
    const { rows } = await db().query<{ id: string }>(
      `select id from public.webhook_events where status in ('received', 'failed') and attempts < $1 and received_at < now() - interval '1 minute'
        order by received_at limit $2`,
      [MAX_ATTEMPTS, limit],
    );
    return rows.map((r) => r.id);
  },
};
