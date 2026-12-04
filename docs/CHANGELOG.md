# Changelog

## Stage 4: Admin settings and Paystack (4 Dec 2026)

- SQL `014_audit_logs` (insert-only), `015_platform_settings` (14 seeded rules), `016_platform_secrets` (ciphertext only, no policies, revoked from clients), `017_payments`, `018_product_review` (`submitted_at`, `reviewed_at/by`, `upload_payment_id`, trigger that resets a decision when a product re-enters review).
- Run `pnpm db:deploy --env=local`, then set `SECRET_ENCRYPTION_KEY` (32+ characters) before saving Paystack keys. Without it key endpoints answer 503 `SECRETS_NOT_CONFIGURED`.
- Paystack keys are entered in the admin UI, encrypted with AES-256-GCM (key derived by HKDF, secret name as AAD), and only a masked hint is ever returned. The secret key is checked live against Paystack (`GET /balance`) before it is saved; bad keys are 422 `PAYSTACK_KEY_INVALID`, a test/live mismatch 422 `PAYSTACK_MODE_MISMATCH`, Paystack down 503. `POST /admin/paystack/test` checks without saving.
- Settings: `GET/PATCH /admin/settings` (partial, audited with before and after), public `GET /settings/public` (no-store). Read fresh on every request, so a toggle changes the seller flow instantly. The upload fee needs saved keys and at least N100.
- Approvals: `GET /admin/approvals/products` (oldest first, keyset), detail, `approve`, `reject {reason}`. With the toggle on, publishing a draft or rejected product sends it to `pending_review`. `GET /admin/summary` feeds the admin overview.
- Upload payment: publishing answers 402 `PAYMENT_REQUIRED` with `details.amountKobo` until `POST /seller/products/:id/upload-payment` and `.../verify` succeed. One fee per listing for its lifetime (resubmits, resumes and restores are free). The verified amount and currency must equal the stored payment. Open checkouts are reused for 30 minutes.
- Tests: 305 (was 191): crypto and rules, Paystack provider and admin HTTP, settings, approvals and payment HTTP, and 17 real Postgres cases (seed parity, RLS, review trigger, settle idempotency).
- Not in this stage: the Paystack webhook (Stage 5), ledger entry for the fee (Stage 6), seller notifications on approve or reject (Stage 10), fee preview while pricing (Stage 6), lodge approval toggle use (Stage 8).

## Stage 3: Seller products (3 Dec 2026)

- SQL `009_product_columns` (drafts may have no category or price, a check forces both for anything live; `fee_mode` kept nullable for the per-product fee later; `rejection_reason`, `fulfilment_note`),
  `010_product_media` (images and one optional video, cover mirrored onto `products.cover_url` by trigger), `011_variations` (groups and values, adjustments in integer kobo, names unique per product and labels per group with deferred checks so a save can swap them),
  `012_inventory` (`inventory_movements` history, `set_stock` locked function that also flips sold out and back), `013_product_storage` (`product-media` bucket, own folder writes).
- Seller API `/seller/products`: list (status tabs, search, low stock, cursor, counts), create draft, get, whole-product save, delete draft, status actions (publish, pause, mark sold, archive, restore), duplicate.
  Publish needs an approved store (403 `PUBLISH_BLOCKED` while pending, or suspended with publishing blocked) and a complete product (422 `PUBLISH_INCOMPLETE` with the missing fields). Live products must stay complete when edited.
- Media URLs must point into the seller's own storage folder; unused files are deleted after a save (shared by duplicates, so references are checked first).
- `lib/pricing.ts`: `unit_price = base + sum(adjustments)` and the buyer price range, in integer kobo. Tested with the PRD example (5,000 + XL 1,000 = 6,000).
- `pnpm business-status -- --env=local --username=... --status=active` approves a store by hand until KYC and the admin Businesses screen exist (Stages 9 and 10).
- Tests: 191 (was 79): pricing, readiness, media guard, cursor, 66 HTTP cases (guards, validation, every status transition), and 23 real Postgres cases (constraints, cover trigger, ids and foreign ids, label swap, stock history, sold-out flip, 8-way parallel stock writes, RLS, paging).
- Not in this stage: the fee preview while pricing (needs the fee settings, Stage 4 and 6), the approval toggle and upload payment (Stage 4), the public product page (Stage 5 and 7), stock history screen (Stage 7).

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
- `pnpm seed:catalogue -- --env=local` adds optional starter categories (safe to re-run).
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
