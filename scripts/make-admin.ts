/**
 * Promote (or demote) an existing account to SUPER admin: every scope, and not editable from the Teams screen.
 * (Other admins are added from Teams in the admin area, with only the scopes they are given.) Admins cannot be created from the app on purpose.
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
  await client.query('begin');
  const { rows } = await client.query<{ id: string; role: string }>(
    `update public.profiles set role = $2::public.user_role where email = $1 returning id, role`,
    [email, role],
  );
  if (!rows[0]) {
    await client.query('rollback');
    console.error(`No profile for ${email}. Sign up with that email first.`);
    process.exit(1);
  }
  // The profile trigger created (or removed) the admin_members row; the script's admin is a super admin with every scope.
  if (role === 'admin') await client.query('update public.admin_members set is_super = true, active = true where user_id = $1', [rows[0].id]);
  await client.query('commit');
  console.log(`${email} is now ${rows[0].role === 'admin' ? 'a super admin' : rows[0].role} (${rows[0].id})`);
} finally {
  await client.end();
}
