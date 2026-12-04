# settings

Stage 4. Platform rules an admin edits without a deploy (PRD 5.15). One row per setting in `platform_settings` (jsonb).

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /settings/public` | anyone | approval toggles and the upload fee only (`no-store`) |
| `GET /admin/settings` | admin | every setting |
| `PATCH /admin/settings` | admin | any subset. Unknown names are 400. Audited with `{ field: { from, to } }` |

- `registry.ts` is the single list of settings: type, limits, default, public or not. Money is integer kobo, the fee is basis points (`feePercentBps: 500` = 5 %).
- Rows are read fresh on every call (no cache), so a toggle changes the seller flow on the very next request.
- A missing row or a value that fails today's rules falls back to the default, never an error.
- Turning the upload fee on needs a fee of at least NGN 100 and a saved Paystack secret key (422 `SETTINGS_INVALID` / `PAYSTACK_NOT_CONFIGURED`).
- Adding a setting: add it to `registry.ts`, seed its default in a **new** numbered SQL file, extend the settings screen. `tests/settings.db.test.ts` fails if SQL and registry disagree.
- Consumed later: fees and payouts (Stage 6), reservations (5), lodge release and listing expiry (8). They are editable now so the admin page is complete.
