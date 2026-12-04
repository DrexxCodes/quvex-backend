# Backend architecture

## Module shape

Every feature is a folder in `src/modules/<name>/`:

| File | Responsibility |
|---|---|
| `routes.ts` | Default-exported Fastify plugin. Declares URLs and zod schemas. No logic. |
| `controller.ts` | Reads the request, calls the service, shapes the reply. |
| `service.ts` | Business rules. Calls repositories and providers. |
| `repository.ts` | The only place that touches SQL or the Supabase client. |
| `schema.ts` | zod schemas. They validate input, serialize output and feed OpenAPI. |
| `types.ts` | Types shared inside the module. |
| `README.md` | What the module owns, endpoints, gotchas. |

Register a new module in `src/modules/index.ts`. Reference module: `health`.

## Rules

- **Money is integer kobo.** Use `src/lib/money.ts`. No floats, no money mutation outside ledger SQL functions.
- **Validation everywhere.** Every route declares zod `schema` for body, params, query and response.
- **Errors.** Throw `AppError` helpers from `src/lib/errors.ts`. The global handler returns
  `{ error: { code, message, requestId } }`.
- **Auth.** `src/plugins/auth.ts` fills `request.auth` (Stage 1). Guard routes with
  `preValidation: app.requireRole('seller')` (preValidation, so guests get 401 before body validation).
- **Webhooks.** Opt in to the raw body per route with `config: { rawBody: true }`, verify the signature
  on the raw bytes, then store the event before processing.
- **Config.** Import `config` from `src/config`. Never read `process.env` elsewhere.
- **Secrets.** Paystack keys live encrypted in `platform_secrets`, decrypted in the backend only.

## Pagination and counts

- List endpoints use **keyset cursors** (`{ items, nextCursor }`), never offsets. Cursors are opaque, validated, and bound to one sort (`modules/catalog/cursor.ts`).
- Counters that the UI reads often (`categories.product_count`) are **stored fields maintained by triggers**, with a SQL repair function. Do not count at read time.

## SQL

- Files in `sql/` are named `NNN_snake_case.sql`, sequential, idempotent (`if not exists`, `create or replace`).
- Never edit an applied file. Add a new one. `db:deploy` fails on checksum drift.
- RLS on every table, enabled in the same file that creates it.
- Attach `set_updated_at()` to mutable tables, `forbid_update_delete()` to insert-only money tables.
- Prod deploys require typing `deploy prod` (or `--confirm=prod` in CI).

## Settings, secrets and audit

- Platform rules live in `platform_settings`, defined once in `modules/settings/registry.ts` (a DB test checks the SQL seed matches). Read per request, never cached.
- Third-party keys live in `platform_secrets`, encrypted in the app (`lib/crypto.ts`). RLS has no policies, so only the backend connection reads them.
- Admin actions write to `audit_logs` in the same transaction as the change (`modules/audit`). The table is insert-only.

## Environments

`APP_ENV=local|prod` picks `.env.local` or `.env.prod`. Production additionally requires the SES, Firebase and
encryption keys, and the mailer only sends when `APP_ENV=prod`.
