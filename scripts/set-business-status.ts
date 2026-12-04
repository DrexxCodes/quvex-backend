/**
 * Change a business status by hand until the admin Businesses screen and KYC review exist (Stages 9 and 10).
 *   pnpm business-status -- --env=local --username=ada_store --status=active
 *   pnpm business-status -- --env=local --username=ada_store --status=suspended --reason="Chargebacks" --block-publishing
 * Statuses: pending, active, suspended, banned. A pending business can save drafts but cannot publish.
 */
import pg from 'pg';
import { loadEnvFile } from '../src/config/env.js';

const flags = new Map<string, string>();
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--')) {
    const [k, ...v] = a.slice(2).split('=');
    flags.set(k!, v.join('=') || 'true');
  }
}
const env = flags.get('env');
const username = flags.get('username')?.replace(/^@/, '').toLowerCase();
const status = flags.get('status');
const reason = flags.get('reason') ?? null;
const block = flags.has('block-publishing');
if ((env !== 'local' && env !== 'prod') || !username || !status || !['pending', 'active', 'suspended', 'banned'].includes(status)) {
  console.error('usage: business-status --env=local|prod --username=<store username> --status=pending|active|suspended|banned [--reason=text] [--block-publishing]');
  process.exit(1);
}

loadEnvFile(env);
if (!process.env.DATABASE_URL) {
  console.error(`DATABASE_URL is not set for ${env}`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: env === 'prod' ? { rejectUnauthorized: false } : undefined });
await client.connect();
try {
  const { rows } = await client.query<{ store_name: string; status: string }>(
    `update public.businesses
        set status = $2::public.business_status,
            status_reason = case when $2 in ('suspended', 'banned') then $3 else null end,
            block_publishing = case when $2 = 'suspended' then $4 else false end
      where username = $1
  returning store_name, status`,
    [username, status, reason, block],
  );
  if (!rows[0]) {
    console.error(`No business with username @${username}`);
    process.exit(1);
  }
  console.log(`${rows[0].store_name} (@${username}) is now ${rows[0].status}`);
} finally {
  await client.end();
}
