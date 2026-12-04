# quvex-backend

Fastify + TypeScript API for Quvex. All writes, payments, webhooks, emails and push go through here.
Database and auth are Supabase.

## Quick start

```bash
pnpm install
cp .env.example .env.local        # fill in Supabase + DATABASE_URL
pnpm db:deploy --env=local        # apply sql/ files
pnpm dev:local                    # http://localhost:4000  (docs at /docs)
```

## Scripts

| Script | What it does |
|---|---|
| `dev:local` / `dev:prod` | watch mode, loading `.env.local` / `.env.prod` |
| `build:local` / `build:prod` | compile to `dist/` with that env's file selected |
| `start:local` / `start:prod` | run the compiled server |
| `db:deploy --env=local\|prod` | apply ordered SQL files, tracked in `schema_migrations` |
| `db:deploy --env=prod --dry-run` | list pending files, change nothing |
| `openapi` | write `docs/openapi.json` from route schemas |
| `typecheck`, `lint`, `test` | CI checks |

`APP_ENV` (`local` or `prod`) selects the env file. Real process env vars always override file values.
Paystack keys are not env vars: admins enter them at `/admin/settings`, and they are stored AES-256-GCM encrypted. That needs `SECRET_ENCRYPTION_KEY` (32+ characters) in the env; without it the key endpoints answer 503.

## Layout

```
src/modules/<feature>/   routes, controller, service, repository, schema, types, README
src/providers/           paystack, ses, fcm, supabase
src/plugins/             auth, rbac, rate-limit, raw-body
src/jobs/                expiry, reservations, escrow release, reconciliation
src/config  src/lib  src/types
sql/                     001_*.sql ... numbered, idempotent
scripts/                 db-deploy.ts, generate-openapi.ts
docs/                    ARCHITECTURE.md, CHANGELOG.md, openapi.json
```

See `docs/ARCHITECTURE.md` for conventions (module shape, money, SQL rules).
