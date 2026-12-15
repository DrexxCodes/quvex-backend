/**
 * db:deploy: applies ordered SQL files from /sql, tracking them in public.schema_migrations.
 *
 *   pnpm db:deploy --env=local
 *   pnpm db:deploy --env=prod --dry-run
 *   pnpm db:deploy --env=prod                 (asks you to type "deploy prod")
 *   pnpm db:deploy --env=prod --confirm=prod  (non-interactive CI confirmation)
 *   (pnpm passes flags straight through, no extra `--` needed. A leading `--` is also accepted.)
 *
 * Each file runs in its own transaction. Applied files are skipped. A changed checksum on an
 * applied file fails the run (add a new numbered file instead) unless --ignore-drift is passed.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadEnvFile } from '../src/config/env.js';
import { explainPgError, pgSsl } from '../src/lib/pg-config.js';
import type { AppEnv } from '../src/config/env.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SQL_DIR = join(ROOT, 'sql');
const FILE_RE = /^\d{3,}_[a-z0-9_]+\.sql$/;
const LOCK_KEY = 7_040_201; // arbitrary, stable advisory-lock id

function parseArgs(argv: string[]) {
  const flags = new Map<string, string | true>();
  for (const a of argv) {
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    flags.set(k!, v ?? true);
  }
  const env = flags.get('env');
  if (env !== 'local' && env !== 'prod') {
    throw new Error('Pass --env=local or --env=prod');
  }
  return {
    env: env as AppEnv,
    dryRun: flags.has('dry-run'),
    confirm: flags.get('confirm'),
    ignoreDrift: flags.has('ignore-drift'),
  };
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function confirmProd(confirmFlag: string | true | undefined) {
  if (confirmFlag === 'prod') return;
  if (!process.stdin.isTTY) {
    throw new Error('Refusing to deploy to prod without a terminal. Pass --confirm=prod to confirm explicitly.');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('You are about to change the PRODUCTION database. Type "deploy prod" to continue: ');
  rl.close();
  if (answer.trim() !== 'deploy prod') throw new Error('Cancelled.');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envFile = loadEnvFile(args.env);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error(`DATABASE_URL is not set (looked in ${envFile ?? `.env.${args.env}`} and the process env)`);

  const files = (await readdir(SQL_DIR)).filter((f) => FILE_RE.test(f)).sort();
  const dupes = files.filter((f, i) => i > 0 && f.slice(0, 3) === files[i - 1]!.slice(0, 3));
  if (dupes.length) throw new Error(`Duplicate sequence numbers: ${dupes.join(', ')}`);

  const client = new pg.Client({
    connectionString: url,
    ssl: pgSsl(url),
  });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(explainPgError(err, url), { cause: err });
  }

  try {
    await client.query(`
      create table if not exists public.schema_migrations (
        filename   text primary key,
        checksum   text not null,
        applied_at timestamptz not null default now()
      );
      alter table public.schema_migrations enable row level security;
    `);

    const applied = new Map<string, string>(
      (await client.query<{ filename: string; checksum: string }>('select filename, checksum from public.schema_migrations'))
        .rows.map((r) => [r.filename, r.checksum]),
    );

    const pending: { file: string; sql: string; checksum: string }[] = [];
    for (const file of files) {
      const sql = await readFile(join(SQL_DIR, file), 'utf8');
      const checksum = sha(sql);
      const previous = applied.get(file);
      if (previous === undefined) pending.push({ file, sql, checksum });
      else if (previous !== checksum && !args.ignoreDrift) {
        throw new Error(`${file} was edited after it was applied. Add a new numbered file instead (or pass --ignore-drift).`);
      }
    }

    console.log(`[db:deploy] env=${args.env} applied=${applied.size} pending=${pending.length}`);
    if (args.dryRun) {
      for (const p of pending) console.log(`  would apply  ${p.file}`);
      if (!pending.length) console.log('  nothing to apply');
      return;
    }
    if (!pending.length) return;

    if (args.env === 'prod') await confirmProd(args.confirm);

    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    try {
      for (const p of pending) {
        process.stdout.write(`  applying     ${p.file} ... `);
        try {
          await client.query('begin');
          await client.query(p.sql);
          await client.query('insert into public.schema_migrations (filename, checksum) values ($1, $2)', [p.file, p.checksum]);
          await client.query('commit');
          console.log('ok');
        } catch (err) {
          await client.query('rollback');
          console.log('FAILED');
          throw err;
        }
      }
    } finally {
      await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]);
    }
    console.log(`[db:deploy] done, ${pending.length} file(s) applied`);
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  console.error(`[db:deploy] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
