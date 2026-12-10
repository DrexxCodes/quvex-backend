# lodges

Lodge listings (PRD 5.9): one room or flat that one student rents. Not a product: no stock, no variations.

- **Price** is three parts, `annual_rent + caution + agency/legal fee`; the SQL generates the total so it can never disagree.
- **Location** is plain text for now (state, institution, campus, zone). Stage 9 adds the managed locations hierarchy.
- **Media**: 3 to 8 photos and one optional video, in the existing `product-media` bucket (own-folder rule). The first photo is the cover.
- **Lifecycle**: `draft → (pending_review) → active → paused | rented | expired | archived`. `pending_review` only when the admin turned on "review lodges". `expired` happens when `listingExpiryDays` pass; **Renew is free**. `rented` is set automatically when a student's money lands in escrow, or by the agent.
- Edits to a live lodge must stay complete (422 `PUBLISH_INCOMPLETE`). Anything the student already paid for is a snapshot on the escrow, so later edits change nothing for them.

Files: `rules.ts` (readiness, transitions, availability: pure, unit tested) · `repository.ts` (all SQL) · `service.ts` · `routes.ts` (public + `/seller/lodges`) · `admin.routes.ts` (`/admin/approvals/lodges`) · `cursor.ts` (keyset paging for 3 sorts).

Public: `GET /catalog/lodges`, `GET /catalog/lodges/:slug` (availability: available / reserved / rented / expired, plus the price the student pays).
SQL: `sql/031_lodge_listings.sql`.
