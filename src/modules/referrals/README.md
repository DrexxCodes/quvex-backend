# referrals

Stage 11. One code per person, `qvx-` plus 6 lowercase letters or digits (`qvx-a93c4d`), shared as `/signup?ref=qvx-a93c4d`.

- **Signup**: the signup page puts the code in the signup metadata (`ref`). A trigger on `profiles` (sql/041) attaches the new person to the code; it is
  **counted** once the email is confirmed (Google sign-ins are confirmed straight away). A bad code never blocks a signup.
- **Google**: cannot carry metadata, so the frontend keeps the code in a short-lived cookie and calls `POST /referrals/claim` after sign-in. The database accepts it only for an account under a day old with no referrer.
- **Numbers**: counting is one transaction that bumps `referral_stats` (all-time total per person), `referral_daily` (per person per Lagos day, for the 7-day graph) and `referral_codes.uses`.
- **Routes**: `GET /referrals/me`, `POST /referrals/me/code`, `GET /referrals/check?code=`, `POST /referrals/claim`; admin (scope `referrals.view`): `GET /admin/referrals`, `GET /admin/referrals/:id`, `GET /admin/referrals/:id/signups`. Lists are keyset-paged, 20 at a time.
- Layout: `routes.ts`, `service.ts`, `repository.ts`, `rules.ts`, `schema.ts`, `types.ts`.
