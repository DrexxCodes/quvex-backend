# Changelog

## Stage 1: Auth and roles (2 Dec 2026)

- SQL `003_profiles` (profile per auth user via trigger, role always `user` on signup, role-edit blocked for signed-in users, RLS),
  `004_businesses` (store profile, unique citext username, status `pending|active|suspended|banned`, RLS), `005_storage` (public `business-media` bucket, own-folder writes).
- Auth plugin verifies the Supabase JWT and loads role plus business status from the database on every request, so bans and role changes apply at once.
- Guards: `requireAuth`, `requireRole(...)`, `requireSeller()` (use as `preValidation`, so guests get 401 before body validation).
- Auth module: `GET/PATCH /auth/me`, `GET /auth/username-available` (rate limited), `POST /auth/seller/onboard` (atomic: creates the business and promotes the role).
- `pnpm make-admin -- --env=local --email=...` promotes an account to admin.
- Fixed: error handlers are now registered before plugins so module routes use them (validation errors return 400 `VALIDATION`).
- Tests: 33 (guards, username rules, RLS and role protection on real Postgres via `TEST_DATABASE_URL`).
- Firebase Admin now initialises from `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY` (replaces the service-account JSON var).

## Stage 0: Foundation (1 Dec 2026)

- Fastify 5 app with request ids, helmet, CORS (locked to `APP_URL`), global rate limit, structured errors.
- `APP_ENV` env loading (`.env.local` / `.env.prod`) with zod validation; prod requires SES, Firebase and encryption keys.
- Plugins: auth and rbac (placeholders for Stage 1), rate-limit, raw-body (opt-in per route).
- Module skeleton for every planned module, `health` as the reference module (`/health`, `/health/ready`).
- OpenAPI generated from zod schemas, served at `/docs`, exported with `pnpm openapi`.
- `db:deploy`: ordered, transactional, checksum-tracked, `--dry-run`, prod confirmation.
- SQL `001_extensions`, `002_common_functions` (`set_updated_at`, `forbid_update_delete`).
- Money helpers in integer kobo. Vitest suite, ESLint, CI workflow.
- TypeScript is held at 6.0.x because typescript-eslint does not support 7.x yet.
