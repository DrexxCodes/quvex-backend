# auth

Identity is Supabase Auth (the browser signs in and holds the session). This module owns what Supabase does not:
roles, the seller business profile and username checks.

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /auth/me` | signed in | profile, role and business |
| `PATCH /auth/me` | signed in | name and phone |
| `GET /auth/username-available?username=` | public, 30/min | live check on the onboarding form |
| `POST /auth/seller/onboard` | signed in | creates the business, promotes the role to `seller` |

## How a request is authenticated

`plugins/auth.ts` reads `Authorization: Bearer <supabase access token>`, verifies it with Supabase, then loads
role and business status from the database on every request (`AuthContext`). A ban or role change therefore applies on the
next request, not when the token expires. Guards live in `plugins/rbac.ts`:
`app.requireAuth`, `app.requireRole('admin')`, `app.requireSeller()`.

## Rules

- Roles are changed by the backend only. A database trigger blocks signed-in users from editing `profiles.role`.
- New sellers start `pending`. Stage 4 adds the "Require KYC" toggle and Stage 9 the approval queue.
- Admins are created with `pnpm make-admin -- --env=local --email=you@example.com`.
- Reserved usernames are in `schema.ts`.
