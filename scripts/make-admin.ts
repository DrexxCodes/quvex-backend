/**
 * Promote (or demote) an existing account to admin. Admins cannot be created from the app on purpose.
 *   pnpm make-admin --env=local --email=you@example.com
 *   pnpm make-admin --env=prod  --email=you@example.com --role=user   (demote)
 * The person must have signed up first so a profile exists.
 */
import pg from 'pg';
import { loadEnvFile } from '../src/config/env.js';
import { pgSsl } from '../src/lib/pg-config.js';

const flags = new Map<string, string>();
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    flags.set(k!, v ?? '');
  }
}
const env = flags.get('env');
const email = flags.get('email')?.trim().toLowerCase();
const role = flags.get('role') ?? 'admin';
if ((env !== 'local' && env !== 'prod') || !email || !['admin', 'user'].includes(role)) {
  console.error('usage: make-admin --env=local|prod --email=<email> [--role=admin|user]');
  process.exit(1);
}

loadEnvFile(env);
if (!process.env.DATABASE_URL) {
  console.error(`DATABASE_URL is not set for ${env}`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: pgSsl(process.env.DATABASE_URL ?? '') });
await client.connect();
try {
  const { rows } = await client.query<{ id: string; role: string }>(
    `update public.profiles set role = $2::public.user_role where email = $1 returning id, role`,
    [email, role],
  );
  if (!rows[0]) {
    console.error(`No profile for ${email}. Sign up with that email first.`);
    process.exit(1);
  }
  console.log(`${email} is now ${rows[0].role} (${rows[0].id})`);
} finally {
  await client.end();
}
