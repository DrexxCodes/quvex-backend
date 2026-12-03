/**
 * Shared Postgres connection helpers (server, db:deploy, make-admin, seed scripts).
 * Local Postgres (localhost, 127.0.0.1, ::1) gets no SSL. Every remote host (Supabase) gets SSL,
 * whichever env file it came from, because a hosted "local" database still needs it.
 */
import type { ClientConfig } from 'pg';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal']);

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function pgSsl(url: string): ClientConfig['ssl'] {
  const host = hostOf(url);
  if (!host || LOCAL_HOSTS.has(host)) return undefined;
  return { rejectUnauthorized: false };
}

/** Supabase direct hosts (db.<ref>.supabase.co) only have an IPv6 address. */
export function isSupabaseDirectHost(url: string): boolean {
  const host = hostOf(url);
  return !!host && /^db\.[a-z0-9]+\.supabase\.co$/.test(host);
}

/** Turns raw connection errors into something actionable. Returns the original message otherwise. */
export function explainPgError(err: unknown, url: string | undefined): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | null)?.code;
  if (!url) return message;
  if ((code === 'ENOTFOUND' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH') && isSupabaseDirectHost(url)) {
    return [
      message,
      '',
      `Your DATABASE_URL uses Supabase's direct host (${hostOf(url)}), which is IPv6 only.`,
      'Your network has no IPv6 route to it. Use the Session pooler string instead:',
      '  Supabase dashboard > Connect > Session pooler (port 5432), e.g.',
      '  postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres',
      'Note the user is postgres.<project-ref>, not plain postgres. Do not use the Transaction pooler (6543) for db:deploy.',
    ].join('\n');
  }
  if (code === 'ENOTFOUND') return `${message}\n\nCheck the host in DATABASE_URL for typos and that you are online.`;
  if (code === '28P01') return `${message}\n\nPassword rejected. If it has special characters (@ : / # ?), URL-encode them in DATABASE_URL.`;
  return message;
}
