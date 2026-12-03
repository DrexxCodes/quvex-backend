# Changelog

## Fix: db:deploy ENOTFOUND on Supabase (3 Dec 2026)

- Cause: `db.<ref>.supabase.co` (Supabase direct connection) is IPv6 only; networks without IPv6 fail DNS with `getaddrinfo ENOTFOUND`. Fix is in `.env.local`: use the **Session pooler** string (Connect > Session pooler, port 5432, user `postgres.<ref>`).
- New `src/lib/pg-config.ts`: `pgSsl()` (SSL for every remote host, none for localhost; before, only `--env=prod` got SSL so a hosted "local" database ran unencrypted) and `explainPgError()`.
- `db:deploy` now prints the pooler instructions when it hits this error, and a hint for bad passwords. API pool, `make-admin` and `seed:catalogue` use the same SSL rule.
- Added the missing `.env.example` (README referenced it). Docs and script headers use `pnpm db:deploy --env=local` (pnpm needs no extra `--`).

## Stage 2: Catalogue (2 Dec 2026)

- SQL `006_catalogue` (`categories` with a single stored `product_count`, `sub_categories`, RLS: public sees active rows, admins see all, no client writes, Realtime publication for live counts),
  `007_products` (lean `products` table for listing, filters and counts; Stage 3 extends it with new files) and `008_catalog_storage` (public `catalog-media` bucket, admin-only writes).
- `product_count` is kept by triggers on publish, unpublish, approval change, category move and delete, and by a trigger on `businesses` so a ban hides a seller's products from the counts (and an unban restores them).
  A product counts when it is `active` or `sold_out`, its business is not banned. `recount_categories()` rebuilds every count from the truth (repair tool, backend only).
- A sub category must belong to the product's category (composite foreign key). Category and sub category slugs are unique and lowercase (per category for sub categories).
- Public API: `GET /catalog/categories` (everything with sub categories and counts in one query), `GET /catalog/categories/:slug`, `GET /catalog/products`
  (keyword, sub category, price range in kobo, condition, in stock only, sort new/price/popular, keyset cursor pagination, 20 per page by default). Short edge cache headers on all three.
- Search is parameterised end to end: words match title substrings (trigram index) or an exact tag, `%` and `_` are literal, cursors are validated before they reach a SQL cast.
- Admin API (`/admin/catalogue/...`, admin role only): category and sub category create, edit, delete, drag-order save, and `POST /admin/catalogue/recount`.
  Deleting a category or sub category that products use returns 409 with the count (turn it off instead). Auto slugs get `-2`, `-3` on a clash, a slug the admin typed never changes silently.
- `pnpm seed:catalogue --env=local` adds optional starter categories (safe to re-run).
- New helpers: `lib/slug.ts`, `lib/sql.ts` (`buildSet` whitelist for partial updates, `escapeLike`, Postgres error helpers).
- Tests: 79 (was 35). New: HTTP guards and validation for every route, cursor and helper unit tests, and real Postgres tests for the triggers (including a 120 step random check that counts never drift), RLS, constraints, every filter and sort, and paging with no repeats or gaps.
  With a database URL the DB suites now run one file at a time (`vitest.config.ts`), because they rebuild the schema.
- Not in this stage: audit log entries for catalogue changes (needs `audit_logs`, Stage 10). The `products` table has no media, variations or inventory movements yet (Stage 3).

## Stage 1: Auth and roles (2 Dec 2026)

- SQL `003_profiles` (profile per auth user via trigger, role always `user` on signup, role-edit blocked for signed-in users, RLS),
  `004_businesses` (store profile, unique citext username, status `pending|active|suspended|banned`, RLS), `005_storage` (public `business-media` bucket, own-folder writes).
- Auth plugin verifies the Supabase JWT and loads role plus business status from the database on every request, so bans and role changes apply at once.
- Guards: `requireAuth`, `requireRole(...)`, `requireSeller()` (use as `preValidation`, so guests get 401 before body validation).
- Auth module: `GET/PATCH /auth/me`, `GET /auth/username-available` (rate limited), `POST /auth/seller/onboard` (atomic: creates the business and promotes the role).
- `pnpm make-admin --env=local --email=...` promotes an account to admin.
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
