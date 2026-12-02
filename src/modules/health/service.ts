import { config } from '../../config/index.js';
import { db } from '../../providers/supabase/index.js';
import type { HealthResponse, ReadyResponse } from './schema.js';

export function getHealth(): HealthResponse {
  return {
    status: 'ok',
    env: config.APP_ENV,
    uptime: Math.round(process.uptime()),
    time: new Date().toISOString(),
  };
}

export async function getReadiness(): Promise<ReadyResponse> {
  try {
    await db().query('select 1');
    return { status: 'ok', checks: { database: 'up' } };
  } catch {
    return { status: 'degraded', checks: { database: 'down' } };
  }
}
