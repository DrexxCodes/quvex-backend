# reviews

Ratings and reviews of sellers and lodge agents.

- **Who and when.** A buyer reviews the seller **once per order**, after it is delivered or completed (`POST /orders/:id/review`, signed in or with the order link token). A student reviews the lodge agent **once per booking**, after it is released (`POST /escrows/:id/review`, signed in). 1 to 5 stars and an optional written review (max 1000 characters). The review keeps the names of what was bought and links each product or lodge while it is still listed. Names show as "Ada O.".
- **The rating** is three numbers on `businesses`: `rating_sum`, `rating_count`, `rating_avg` (1 decimal, null with no reviews). `adjust_business_rating` (sql/049) is the one place they change, by a delta, in one statement: new review `(+stars, +1)`, edit `(new - old, 0)`, removal `(-stars, -1)`. Reading a rating is one column; changing one never rescans reviews. The rule in code: `lib/rating.ts`.
- **Editing.** `PATCH /orders/:id/review`, `PATCH /escrows/:id/review`. The buyer can change the stars and words for `reviewEditWindowHours` after first posting it (admin setting, default 48, `0` turns editing off). The window is measured from the first post, not the last edit.
- **No seller replies.** A review is not a comment thread. Sellers see reviews, never answer them.
- **Admin removal.** `GET /admin/businesses/:id/reviews` lists every review of a store (removed ones too, with the reviewer's email and the order or booking number). `POST /admin/reviews/:id/remove` takes one down: a reason (3 to 300 characters) is required, the rating is recalculated, the removal is written to the audit log on the store's history (`review.remove`), and the reviewer gets a `review_removed` notification with the reason (signed-in reviewers; a guest has no account to notify). A removed review stays in the table, hidden, so that order or booking cannot be reviewed again. Admin scopes: `businesses.view` and `businesses.moderate`.
- **Public list.** `GET /catalog/sellers/:username/reviews`: newest first, keyset paged, removed reviews left out, with the store's average and total.
- The seller is told about a new review (in-app and push, no email).
- Not built: a way for admins to see all reviews across stores, reviews of roommate posts.
