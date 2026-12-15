# Changelog

## Account required to check out (15 Dec 2026)

**Deploy only, no SQL.**

- `POST /checkout` now needs a signed-in buyer (`preValidation: requireAuth`): guests get `401` before the body is validated. Admins still get `403`. `checkoutService.start` takes a non-null buyer, so every new order has a `buyer_id`.
- `POST /checkout/verify` stays public so the Paystack return page works even if the session lapsed. Existing guest orders keep their signed tracking links.
- Tests in `stage5-http.test.ts` now cover 401 for guests and bad tokens, 200 for a buyer, and the public verify route.

## Reviews: editing, removal by admins, lodge reviews (14 Dec 2026)

**Run `sql/049_review_edit_remove_lodge.sql` (after 048), then deploy.** It is idempotent. If you have not deployed 048 yet, run both.

- **Editing.** New admin setting `reviewEditWindowHours` (default 48, 0 to 720, `0` turns editing off; key `review_edit_window_hours`). `PATCH /orders/:id/review` and `PATCH /escrows/:id/review` change the stars and words while the window is open, counted from the first post. The seller's rating is adjusted by the difference (`edit_seller_review`); an unchanged save changes nothing. Orders and bookings now return `can.editReview` and `review.editableUntil` / `editedAt`.
- **Sellers cannot reply.** A review is not a comment thread, so nothing was built for this.
- **Admin removal.** `GET /admin/businesses/:id/reviews` (scope `businesses.view`) lists every review of a store, removed ones too, with the reviewer's email and the order or booking number. `POST /admin/reviews/:id/remove` (scope `businesses.moderate`) takes one down with a required reason (3 to 300 characters). In one transaction: the review is hidden (kept, so the same order or booking cannot be reviewed again), the rating is recalculated (back to "no ratings" when the last one goes), an audit row `review.remove` is written on the store's history, and the reviewer gets a `review_removed` notification with the reason (in-app and push; guests have no account to notify). The buyer's order page shows "Your review was removed" with the reason; the seller never sees a removed review.
- **Lodge reviews.** After a lodge booking is released (the student confirmed, the release window passed, or Quvex ruled for the agent) the student can review the agent: `POST /escrows/:id/review`, once per booking. A review now belongs to an order **or** a booking (`seller_reviews.escrow_id`). It lands on the same store rating and the same store reviews page; the public list says "Booked: {lodge}" and links the listing while it is live. Booking responses return `review`, `can.review` and `can.editReview`.
- All rating changes now go through one function, `adjust_business_rating` (a delta in, the new average and count out), so a new review, an edit and a removal cannot disagree.
- Public review items now say what they are (`kind: product | lodge`) and carry `lodgeSlug`.
- **Tests:** `tests/reviews.db.test.ts` now has 14 tests (lodge reviews and which booking states allow them, editing and its window and the 0 setting, removal with the rating, the notification, the audit row, no re-review, the buyer and seller views, the last review going). The whole suite runs against Postgres: 761 pass; the 4 that fail (`chat-http` "is closed to admins" and three in `stage10.db`) fail on the untouched upload too.

## Feature: seller ratings and reviews, and a setting for auto-confirming delivery (14 Dec 2026)

**Run `sql/048_seller_reviews.sql` first** (it is idempotent). Then deploy.

**Ratings**
- A buyer rates the seller **once per order**, **after it is delivered or completed**: `POST /orders/:id/review` with `{ rating: 1-5, body?: string (max 1000) }`. Signed in, or with the order link token (guests). Errors: 404 (not your order), 422 `NOT_REVIEWABLE` (not delivered yet, or cancelled/refunded/disputed), 409 (already reviewed).
- The review keeps a snapshot of what was bought. `GET /catalog/sellers/:username/reviews` (public, newest first, keyset paged) returns each review with those product names, linked only while the product is still listed, plus the store's current average and total. Reviewer names are shown as "Ada O.".
- **How the average is kept.** The `businesses` row holds `rating_sum`, `rating_count` and `rating_avg` (one decimal, null until the first review). The function `submit_seller_review` stores the review and updates all three in one `UPDATE`: `avg = round((sum + stars) / (count + 1), 1)`. Reading a rating is one column; writing one never rescans reviews; its row lock makes concurrent reviews of one seller queue up and all be counted.
  - It differs from "multiply the rounded average by the count, round, add, divide" on purpose: the stored average only has one decimal, so rebuilding the total from it drifts. With a realistic mix of stars the shortcut is already wrong at review 14 (4.3 instead of 4.2) and ends at 3.8 instead of 4.0 after 400 reviews (`tests/rating.test.ts`). Keeping the exact sum gives the same answer whenever the shortcut is right, and never drifts.
- `rating` is now filled in on the storefront (`GET /catalog/sellers/:username`) and on the product page's seller block; it stays `null` until the first review.
- Order detail (`GET /orders/:id`, track, seller order, admin lookup) now returns `review` (or null) and `can.review`.
- The seller gets an in-app and push notification (`review_received`) with the stars and the review text. No email.

**Auto-confirm delivery**
- New admin setting `orderAutoConfirmDays` (default 7, 1 to 60; key `order_auto_confirm_days`). A delivered order that the buyer has neither confirmed nor raised a refund on for that many days is confirmed for them (status `completed`, timeline: "Confirmed automatically: no confirmation or problem reported within N days of delivery"). Orders with an open refund request, and orders still `shipped`, are never auto-confirmed. Before this the job reused the refund window, which still only controls how long a buyer can ask for a refund.

**Tests**
- New: `tests/rating.test.ts` (the rule, the drift, reviewer names) and `tests/reviews.db.test.ts` (delivered only, once per order, exact average step by step, 6 reviews at once, notification, service access rules, the public list and paging, the order response through its real schema, auto-confirm).
- `tests/helpers/auth-stub.sql` now has `auth.sessions`, which `sql/046_devices.sql` needs: without it the whole database suite could not build.
- Fixed tests that my escrow change (earlier today) broke: the admin summary and analytics mocks lacked the new escrow fields, and a hard-coded "20 settings" count (already stale) now reads the registry.
- Four tests fail on the untouched upload as well and are not related: `chat-http` "is closed to admins", and three in `stage10.db` (link validation in `queue_notification`, and the email/push outbox).
- Not built: editing or deleting a review, a seller reply, an admin tool to remove an abusive review, reviews for lodges.

## Lodge bookings: the agent's logo (14 Dec 2026)

- `GET /escrows/:id` (used by the student, agent and admin screens) now returns `agent.logoUrl` (the store's `logo_url`, or null). `escrowRepository` selects it with the rest of the booking. No SQL changes.

## Feature: "In escrow" visible to sellers and admins (14 Dec 2026)

**Why:** a lodge payment is held in escrow and only enters the seller's ledger when it is released (by design: a refund must never touch the books). Until then the seller wallet, the dashboard and the admin overview showed nothing, so a paid booking looked missing.

- **Ledger rule is unchanged.** Nothing is posted early. This is a read-only figure, so withdrawals, fees, the hold period and refunds behave exactly as before.
- `escrowRepository.heldTotals(scope)`: one aggregate over live escrows (`held`, `disputed`). Seller scope is **net of the Quvex fee** (`total - platform_fee`, what they get if released in full). Admin scope is the full amount buyers paid.
- `GET /wallet/summary` now returns `escrow`. `GET /seller/analytics/overview` returns `escrow` too (current, not date ranged). `GET /admin/summary` returns `escrowHeldKobo` and `escrowDisputedKobo`.
- New shared zod shape `escrowHeldSchema` (escrow module). No SQL changes, nothing to deploy to the database.
- Payout notifications: no change. `transfer.success` already makes the seller a `payout_completed` notification through the `notify_withdrawal` trigger.

## Feature: PIN reset by notification, devices and sessions (13 Dec 2026)

**Changed: forgot-PIN no longer sends an email**
- After the 3 security answers match, the one-use link (30 minutes) is queued as a notification (`kind: pin_reset`): it appears in the notification list at once and is pushed to the seller's devices. Email is switched off for it, so SES is no longer involved and `EMAIL_FAILED` is gone.
- Only the newest reset notification is shown. When a link is used or replaced, the old notifications are hidden and their link (with the token) is cleared, so a spent token is not left in the database.
- **Hardening:** the link now only works for the store of the signed-in seller who opens it (`confirmReset` takes the business id; `consumeResetToken` matches on it). Before, the token alone was enough for any signed-in seller.

**Added: devices and sessions** (new module `modules/devices`)
- `GET /account/devices`: logged-in devices (Supabase sessions: browser, IP, last active) and devices receiving notifications.
- `DELETE /account/sessions/:id`: signs another device out. Its refresh tokens go with the session, and the notification devices that registered from it are removed too.
- `POST /account/sessions/revoke-others`: signs out everything except this session (keeps this browser's own notification device).
- `DELETE /account/push-devices/:id`: stops notifications going to one device.
- Your own session cannot be revoked here. Every revoke is audited (`account.session_revoked`, `account.sessions_revoked_others`, `account.push_device_revoked`).
- `request.auth.sessionId` now comes from the verified token's `session_id` claim (`lib/jwt-claims.ts`). Notification devices store the `sessionId` they registered from (older ones have none and are removed by the device list instead).
- Open to every signed-in role (buyers, sellers, admins).

**SQL (run `046_devices.sql`)**
- `list_user_sessions`, `revoke_user_session`, `revoke_other_sessions`: security-definer functions on `auth.sessions`, scoped to one user id, not callable by `anon` or `authenticated`.
- Index for pin_reset notifications.

**Tests:** `tests/devices.test.ts` (14).

## Fix: duplicate bank codes in the bank list (13 Dec 2026)

- `bankList()` now keeps one entry per bank code, for fresh Paystack data and for the cached or stale copy already stored, so no SQL migration or cache clear is needed. The frontend also de-duplicates, so either side alone is safe.

## Feature: chat, group rooms, chat reports (12 Dec 2026)

**Added**
- `modules/chat`: one-to-one chats and group rooms (at most 10 people; enforced in the service and by a database trigger). Open a chat from a product, store, lodge or roommate post with `POST /chat/conversations`; one chat per pair of people whatever they ask about.
- Messages: `GET/POST /chat/conversations/:id/messages` (older pages by `cursor`, catch-up by `since`; `clientId` makes a resend safe), read marks, mute, unread count.
- Rooms: create from your own chats (`POST /chat/rooms`), invite code and link (`/chat/join/CODE`), admin add / remove / rename, leave (admin role passes on; an empty room closes). A removed person cannot rejoin. People who join see only what is sent after they join.
- Attachments: sellers and agents share their own live products, lodges and roommate posts (`GET /chat/catalog`); anyone in the chat opens the details (`GET /chat/attachments/:type/:id`). The side panel (`GET /chat/conversations/:id/members/:memberId/profile`) returns name, bio, logo, cover and the 10 newest live items.
- Reports: `POST /chat/conversations/:id/report` on a person or a room (reasons include new `off_platform` and `spam`). The last 40 messages are copied next to the report. Admins read them at `GET /admin/reports/:id/chat` (scope `reports.view`). Taking down a reported room closes it.
- Push: every new message sends FCM to the other members (tag `chat-<id>`, link `/chat/<id>`), muted chats skipped, never fails the send.
- `sql/045_chat.sql` (run `db:deploy`): tables, member-limit trigger, RLS so members can read their own chats over Supabase Realtime (all writes go through the API). Turn **Realtime** on for `chat_messages` and `chat_members` if your project does not add them automatically.
- Tests: `chat.db.test.ts`, `chat-http.test.ts`, `chat-rules.test.ts`.

## Feature: admin Users page, account switch-off, 5-device limit (12 Dec 2026)

**Added**
- `modules/users`: `GET /admin/users?email=` (profile with sign-in facts, referral data, store with counts, first 10 withdrawals, push devices from Firestore), `GET /admin/users/:id/withdrawals` (paged; bank accounts cut to the last four digits in SQL), `POST /admin/users/:id/disable | enable | password-reset`. Scopes `users.view`, `users.disable`, `users.reset`. All changes are audited (`user.disable`, `user.enable`, `user.password_reset`).
- **Switching an account off**: `profiles.disabled_at` makes `loadContext` return null, so the person is a guest from their next request. The Supabase ban stops new sign-ins and refreshes, and their push devices are removed. Nobody can act on their own account or a super admin; only a super admin can act on another admin.
- **Password reset**: the link is generated server-side (`generateLink`, recovery) and emailed through the normal mailer. The admin never sees it. It opens the frontend `/auth/confirm`.
- **5 devices per person**: after a device registers, the response goes back first and `deviceStore.pruneOldest` runs afterwards in the background (one count read normally; documents are fetched only when over the limit). "Oldest" = registered longest ago; a device refreshes its time whenever the app opens with notifications on.
- `sql/044_user_accounts.sql` (run `db:deploy`): `disabled_at`, `disabled_reason`, and the profile guard now stops a signed-in person clearing them.
- Tests: `users.test.ts`, plus device-limit cases in `notifications-fcm.test.ts`.

## Fix + feature: push notifications that work, devices in Firestore, admin messages, delete from inbox (12 Dec 2026)

**Fixed (why FCM did not deliver)**
- `providers/fcm`: `messaging/invalid-argument` and `messaging/mismatched-credential` were treated as "dead token", so a wrong Firebase project or a rejected message silently **deleted every device** and the row was marked "skipped". Only `registration-token-not-registered` and `invalid-registration-token` delete a token now. Setup errors (wrong project, bad service account, wrong VAPID key) are a permanent failure with a readable reason in `push_error` and in the admin history.
- The push no longer sends `fcmOptions.link` (FCM needs https, so on http it was dropped and the browser SDK's own click handler took over). `data.link` carries the full address and the service worker opens it.
- Startup logs a warning when `FIREBASE_*` is not set (push used to be skipped without a trace outside prod).

**Added**
- **Firestore device store** (`modules/notifications/devices.ts`, collection `pushDevices`, doc id = sha256 of the token): token, email, role (`buyer` | `seller` | `admin`), `isStaff` (active admin with at least one scope), platform. Written when notifications are turned on and refreshed on every app start while they are on; **deleted when the user turns notifications off or signs out**. `firestore.rules` denies all client access (the backend uses the Admin SDK). `providers/firestore`.
- **Admin messages**: `POST /admin/notifications/send` to one person (by email) or buyers / sellers / staff / everyone, with an optional app page or https link and an option to skip the inbox; `GET /admin/notifications/sent` (history, 20 per page); `GET /admin/notifications/status` (Firebase, Firestore and device counts). New scopes `notifications.view` and `notifications.send`; every send is audited (`notifications.send`).
- **Delete from the inbox**: `DELETE /notifications/:id` and `DELETE /notifications/read`. Rows are hidden (`hidden_at`), not removed, so an email or push still queued is not lost; the purge job removes them after 7 days.
- `sql/043_admin_notifications.sql` (run `db:deploy`): `hidden_at`, links may be https URLs, `admin_broadcasts`, updated purge.
- `lib/link.ts`: safe-link rule (app path or plain https; never javascript:, http:, `//host`).
- Tests: `notifications-fcm.test.ts` (Firestore store against a fake, FCM error handling, links, schemas), `notifications-http.test.ts` (scopes, delete routes).

**Changed**
- Push devices are read from Firestore (`deviceStore`), not `device_tokens`. The old table and its repository methods are left in place, unused. Users re-register on their next app start; no data migration is needed.

**Notes**
- Enable **Firestore (Native mode)** in the Firebase project and deploy `firestore.rules`. The service account needs the Cloud Datastore User role.
- Role and staff status in Firestore refresh when the app next registers the device, so a role change reaches the group filter after that person's next visit.
- Run `pnpm openapi` to refresh `docs/openapi.json`.

## Change: Upstash Redis cache, recent products, app-wide rate limit fallback (11 Dec 2026)

**Added**
- **Upstash Redis** (`@upstash/redis`, REST). Env vars `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (both or neither; see `.env.example`). `providers/redis` gives the client, or null when unset.
- `lib/cache.ts`: `cached(key, ttlSeconds, loader)`, a read-through cache. The entry expires by itself after the TTL (that is the invalidation), concurrent misses share one load, and Redis being down never fails a request (the loader just runs). Keys look like `quvex:<APP_ENV>:...`, so local and prod can share one database.
- `GET /catalog/recent`: the 20 newest listed products, cached 5 minutes (`RECENT_TTL_SECONDS`), for the home page.
- `tests/cache.test.ts` (7 tests).

**Changed**
- **Rate limit across the app**: with Redis the global limit stays at 300 requests per minute per IP. Without Redis nothing is cached, so the limit drops to `FALLBACK_RATE_LIMIT_MAX` (default 100) on every route, including routes that set a looser limit of their own, and a warning is logged at start-up.
- `config/env.ts`: the three new variables; the two Upstash ones must come as a pair.

**Notes**
- Run `pnpm install` (new dependency, `pnpm-lock.yaml` updated).

## Fix: one Order ID per purchase, cart emptied on payment, card data (11 Dec 2026)

**Added**
- `sql/042_checkout_numbers.sql` (run `db:deploy`): every checkout gets a human **Order ID** (`QV-` + 8 characters, unique across checkouts and orders; existing checkouts are back-filled). A purchase from several sellers is still one payment and one checkout, with one order per seller to fulfil, but they now all carry the same Order ID.
- Orders API: `checkoutNumber` on every order, and `checkoutId` on list rows, so the buyer's history can group a purchase.
- Catalogue cards: `needsOptions` (true when a required option such as size or colour must be chosen), so a card can tell "add to cart" from "choose options".

**Fixed**
- Paying now empties the buyer's saved cart in the same transaction that marks the checkout paid, so it no longer depends on the buyer returning from Paystack and a stale copy cannot be merged back at the next login.

**Notes**
- Webhook: `POST {API_URL}/webhooks/paystack`. It was already idempotent (signature checked, event stored under the hash of its body, a repeat answers 200 and does nothing, and fulfilment locks the checkout row and returns "already" the second time). No change needed.
- `docs/openapi.json` is generated: run the generate script to refresh it.

## Fix: product save could hang (11 Dec 2026)

**Fixed**
- `PUT /seller/products/:id`: the update's validation step (archived and live-product checks, category check) is async but was not awaited. A failure inside it became an unhandled rejection, so the request could be left without any answer and the validation never actually blocked the write. It is now awaited inside the transaction, so a bad category answers 400, a live product that is no longer complete answers 422, and an archived product answers 409.

## Stage 11: Referrals, Teams and scopes (11 Dec 2026)

**Added: referrals**
- `sql/041_referrals.sql`: `referral_codes` (one per person, `qvx-` + 6 lowercase letters or digits, e.g. `qvx-a93c4d`, with a `uses` counter), `referrals` (one row per referred person), `referral_stats` (all-time total per person), `referral_daily` (signups per person per Africa/Lagos day, for the last-7-days graph). Functions `referral_attach`, `referral_count`, `referral_claim`.
- A signup carrying `ref` in its metadata is attached by a trigger on `profiles` and **counted once the email is confirmed** (Google sign-ins count at once). Counting is a single transaction: total, daily row and code uses move together, and the conditional update means two callers can never count the same person twice. A wrong code never blocks a signup.
- `modules/referrals`: `GET /referrals/me`, `POST /referrals/me/code` (idempotent), public `GET /referrals/check?code=`, `POST /referrals/claim` (for Google: only for an account under a day old with no referrer). Admin: `GET /admin/referrals` (20 at a time, keyset), `GET /admin/referrals/:id` (owner, all-time total, last 7 days), `GET /admin/referrals/:id/signups` (20 at a time, counted or pending).

**Added: Teams and scopes**
- `sql/040_admin_team.sql`: `admin_members` (super flag, active flag, who added them) and `admin_scopes`. A trigger keeps members in step with `profiles.role`. Admins that existed before become super admins (they were all made by the script).
- `modules/iam`: scope catalogue (`scopes.ts`, 32 scopes: one `view` per admin page plus one per action), route policy table (`route-scopes.ts`), `GET /iam/me` (scopes + catalogue, for the layout), Teams routes `GET|POST /admin/team`, `PATCH|DELETE /admin/team/:userId`.
- `plugins/scopes.ts`: one hook enforces the table on every `/admin` request (401 guest, 403 without the scope, inactive admins locked out), and the server **refuses to start** if an `/admin` route has no scope.
- `authRepository.loadContext` reads the scopes with the role on every request, so switching a scope or an admin off applies on the next call. `AuthContext.admin` carries `isSuper`, `active`, `scopes`.
- Rules: only a super admin adds or removes admins; super admins cannot be edited from the app; nobody edits their own access; a teammate with `team.manage` can only grant or revoke scopes they hold. Granting an action grants its View; revoking View revokes its actions. Every change is audited (`team.add`, `team.update`, `team.remove`) in the same transaction.
- `pnpm make-admin` now makes a **super admin**.

**Changed**
- Test stubs for admins carry `admin: { isSuper: true, ... }`; the auth stub gained `email_confirmed_at`.
- 41 new tests (`stage11-units`, `stage11-http`, `stage11.db`); 660 in total.

**Decisions to confirm**
- A referral counts when the email is confirmed, not at form submit, so fake addresses do not inflate numbers.
- One code per person; generating again returns the same one.
- Adding an admin needs an existing buyer account (store owners cannot join).
- Reading Settings needs `settings.view`; the Paystack card needs `paystack.view` (separate scopes).

## Store logo and cover endpoint (10 Dec 2026)

- `PATCH /auth/seller/store` body `{ logoUrl?, bannerUrl? }` (null clears). Seller only, not for banned stores, rate limited 20/min. Files must be in the caller's own folder of the `business-media` bucket (same guard as product media, now bucket-aware: `isOwnMediaUrl(url, supabaseUrl, userId, bucket?)`).
- Test added in `tests/media-guard.test.ts`. No migration.

## Stage 10: Moderation and notifications (10 Dec 2026)

**Added**
- `sql/037_notifications.sql`: `notifications` (the in-app inbox and the email/push outbox in one table, with per-channel status, attempts and next try), `device_tokens`, `queue_notification()` (deduped by key), realtime on `notifications` and `businesses`.
- `sql/038_notification_triggers.sql`: database triggers queue a notification in the same transaction as the event: orders (confirmed, new, processing, shipped, delivered, completed, out-of-stock cancel), refunds, escrow and disputes, payouts, PIN lock, payout freezes, store suspended/banned/restored, listing approvals and expiries, verification decisions, reports (in-app only), low stock, plus admin alerts (escalated refund, dispute, payout pending).
- `sql/039_moderation.sql`: `status_changed_at/by`, `restore_status_for()`, `lift_expired_suspensions()`, report notes and indexes.
- `modules/notifications`: `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/read`, `POST|DELETE /notifications/devices`; delivery service with leased claiming and retries (1m, 5m, 15m, 1h, 3h, then `failed`).
- `modules/moderation`: admin stores list and detail, `approve`, `suspend` (reason, optional days, optional publishing block), `ban`, `restore`; one reports queue for products, lodges, roommate posts and stores (`dismiss` or `takedown`, closes every open report on the item); audit viewer `GET /admin/audit`. Every change is audited in the same transaction.
- Providers: SES (prod only, sender `<store>@EMAIL_DOMAIN` shown as "Store via Quvex", transient vs permanent errors) and FCM multicast (dead tokens removed).
- Jobs: `notify-dispatch` (15 s), `moderation-sweep` (60 s: lifts expired suspensions, queues low-stock alerts), `purge-notifications` (15 min, read rows older than 90 days).
- `/admin/summary` also returns `openReports` and `suspendedBusinesses`; the auth business payload and the public store payload gained `suspendedUntil` and `id`.
- Forgot-PIN mail failures now answer 503 `EMAIL_FAILED`.
- New tests (`stage10.db`, `stage10-units`, `stage10-http`); 618 in total. The roommate report tests moved from stage 9 into stage 10.

**Changed**
- The roommate-only report queue moved into the moderation module (`/admin/reports` now covers everything).

**Decisions to confirm**
- A takedown sets a product or lodge to `rejected` (roommate post to `removed`) with the admin's note as the reason. With approvals switched off the owner can resubmit it straight away.
- Suspended: no withdrawals, orders keep arriving; with the publishing block, no new listings. Banned: storefront hidden, seller area closed, restore is admin-only.
- `status_reason` and `suspended_until` are still readable by anonymous users through the public business RLS policy (it predates this stage). Worth narrowing in a later pass.



## Stage 9: Locations, verification and roommates (9 Dec 2026)

**Added**
- `sql/034_locations.sql`: managed `locations` (state, school, campus, zone, plus city hubs), preloaded with the UNIZIK tree, `active_locations` view, `lodge_listings.zone_id`.
- `sql/035_verification.sql`: `badge` on profiles and stores, `profiles.location_id`, `verifications`, private `kyc-docs` bucket, `decide_verification`, `upgrade_to_alumni`, photo-deleted marker. Four settings: `kycRequiredSellers`, `kycPurgeDays`, `roommateExpiryDays`, `approvalRequiredRoommates`.
- `sql/036_roommates.sql`: `roommate_posts`, `roommate_media`, `reports`, `contact_logs`.
- `modules/locations`, `modules/verification`, `modules/roommates` (see their READMEs).
- Lodges: pick a zone (`zoneId` fills the place names), filter browse by `zoneId` or `campusId`, `POST /catalog/lodges/:id/contact` (agreement ticked, signed in, logged).
- Verified badge in the public seller data (product page seller block, store page), lodge cards and pages, escrow and order screens.
- Job `verification-sweep` (every 15 min): expire roommate posts, delete ID photos past their date.
- `/admin/summary` also returns `pendingVerifications` and `pendingRoommates`.
- 68 new tests (`stage9.db`, `stage9-units`, `stage9-http`), 567 in total.

**Decisions to confirm**
- With the KYC toggle on (the default) a new store is `pending` until its ID is approved. That approval is what lets a seller publish. Before this stage nothing could move a store out of `pending`.
- The lodge agent's phone is shown after the student ticks the agreement and is signed in (PRD 5.17), logged. Payment still only goes through escrow. Roommate contact is the same: signed in, logged.
- Same-gender matching needs the viewer to say who they are looking as once (remembered on the device). There is no gender on the account.
- Roommate posts need Verified Student exactly (Alumni can no longer post).
- ID photos of a pending request are never auto-deleted; a decided request's are deleted `kycPurgeDays` after the decision.
- Reports are basic (roommate screen only) until Stage 10.

**Changed**
- `createBusiness` takes the KYC setting (default on). `protect_profile_columns` also blocks clients from writing badges.
- Orphan-file checks also look at `roommate_media`.
- Settings: 16 -> 20 fields.

## Stage 8: Lodges and escrow (7 Dec 2026)

**Added**
- `sql/031_lodge_listings.sql`: `lodge_listings` (itemised rent, caution and agency fee, generated total, text location, amenities, expiry) and `lodge_media` (cover mirror trigger, one video). RLS: public sees live lodges of unbanned stores.
- `sql/032_escrows.sql`: `escrows` (snapshot of listing and fee rule, one escrow with money per lodge), `escrow_events`, `disputes`, `dispute_messages` (the last two insert-only). `payments.purpose` now allows `lodge`.
- `sql/033_escrow_functions.sql`: `fund_escrow`, `release_escrow`, `open_escrow_dispute`, `withdraw_escrow_dispute`, `resolve_escrow_dispute`, `finish_escrow_refund`, `expire_lodge_listings`. `ledger_entries.escrow_id` added; sale and fee entries may belong to an escrow instead of an order. `wallet_day_totals` counts lodge releases as sales.
- `modules/lodges`: public browse and page (`/catalog/lodges`, keyset, 3 sorts, filters), agent CRUD and lifecycle (`/seller/lodges`, free renew), admin approval queue (`/admin/approvals/lodges`).
- `modules/escrow`: checkout (`/lodges/checkout`, `/verify`), `/escrows`, confirm, dispute, notes, withdraw, `/seller/escrows`, admin `/admin/escrows`, `/resolve`, `/retry-refund`.
- Job `lodge-escrow` (every 5 min): auto-release, close unpaid bookings, send stuck refunds, expire listings.
- Webhook: `charge.success` for `lodge` payments and escrow refunds are handled before the order refund path.
- `/admin/summary` now also returns `pendingLodges`, `openDisputes`, `heldEscrows`.
- Wallet day sheet lists lodge releases (`kind: 'lodge'`); admin ledger explorer shows the escrow number.
- 66 new tests (`stage8.db`, `stage8-units`, `stage8-http`), 499 in total.

**Decisions to confirm**
- Lodge listings are free to publish: the pay-to-upload toggle still covers products only.
- Any seller may list lodges (not only `lodge_agent` stores). Easy to restrict.
- A lodge needs at least 3 photos to go live.
- Dispute window = the auto-release window. After release, there is no dispute path; refunds after release are a manual admin matter.
- The caution fee is released with the rest. A separate caution-return flow is not built.
- Price edits on a rented lodge are allowed: the escrow keeps its own snapshot.

**Changed**
- `products/repository.ts`: orphan-file check also looks at `lodge_media` (one shared bucket).

## Stage 7: Storefronts, analytics and inventory (6 Dec 2026)

- SQL `030_low_stock_alerts`: table `low_stock_alerts` (one row per crossing), partial unique index on open alerts (this is what guarantees "once"), triggers on `products` and `variation_values` calling `refresh_low_stock`, `claim_low_stock_alerts(n)` (`for update skip locked`, stamps `notified_at` for Stage 10). Backfills alerts for products already low.
- Public storefront: `GET /catalog/sellers/:username` (leading `@` accepted, banned stores are 404) and `GET /catalog/sellers/:username/products` (keyset, 20 per page by default, `q` and `sort`). Product detail now carries a `seller` brief (kind, active, joined, live product count, `rating` always null until reviews ship).
- Seller analytics: `GET /seller/analytics/overview?from&to` from `ledger_entries`, so every figure reconciles with the wallet calendar. Totals, previous period (same length, ending the day before), daily series, order status, category share (top 5 plus Other), top products. Range default 30 days, max 366.
- Seller inventory: `GET /seller/inventory` (tabs all, low, out, untracked, search, counts), `/alerts`, `/products/:id/movements` (keyset history), `PATCH /seller/inventory/stock` (1 to 100 updates, all or nothing, products locked in id order).
- Tests: 433 (was 387): alert once, restock then re-cross, concurrent sales, claim once, RLS, storefront paging 20/20/5, analytics vs ledger, seller isolation, bulk stock.
- Not yet: alerts are in-app only; email and push go out with Stage 10. Ratings are a placeholder. A cancelled order stays in analytics until a refund posts, because the ledger records the sale at payment.

## Stage 6: Payouts and seller wallet (6 Dec 2026)

- SQL `026_ledger` (insert-only `ledger_entries`, `wallets`, `post_order_sale`, `post_order_refund`, `post_upload_fee`), `027_withdrawals` (bank accounts, bank list cache, withdrawals, `wallet_day_totals`, `wallet_balances`, `create_withdrawal`, `reverse_withdrawal`, backfill of existing orders, refunds and upload fees), `028_pin_security` (10 seeded questions, hashed PIN and answers, attempt counters, reset tokens), `029_payout_controls` (freezes, payout fee tiers, flat override).
- Money is posted inside the same transaction that pays, refunds or settles, so the ledger cannot drift. Each sale waits `holdPeriodDays`; an open refund or dispute holds it back; a refund inside the hold shrinks the pending money and returns its share of the platform fee.
- Withdrawals are per sale day, idempotent by key, and locked per wallet: two taps or two devices give one withdrawal. The amount the seller saw is sent back and checked (`AMOUNT_CHANGED` if the day moved). A failed, reversed or rejected transfer posts opposite entries and the day is withdrawable again.
- Seller API: `/wallet/summary`, `/calendar?month=`, `/days/:day`, `/banks`, `/accounts`, `/accounts/resolve`, `/security/*` (setup, change, forgot via emailed link), `/withdrawals/pin-check`, `/withdrawals`, `/fee-preview`, `PATCH /wallet/fee-mode`. PIN routes are rate limited on top of the lockout (3 wrong, `pinLockoutMinutes`).
- Admin API: `/admin/money/*` (summary, approvals, ledger), `/admin/payouts/freezes` (seller-day, global-day, payout-date), `/fees` (tiers and flat override), `/questions`, `/sellers` and `unlock-pin`. All writes are audited.
- Paystack: bank list, account resolve, recipients, transfers, verify, balance. Webhook handles `transfer.success|failed|reversed`; job `reconcile-transfers` (every 2 min) settles transfers whose webhook never arrived.
- Tests: 387 (was 343): units, HTTP, and DB tests for posting, hold, replay, double withdraw, concurrency, reversal, refunds, freezes, PIN lockout.
- Needs: turn OFF transfer OTP in the Paystack dashboard (Settings, Preferences) or transfers wait for an OTP no one can enter.
- Not yet: emails are logged in dev and answer 503 `EMAIL_NOT_CONFIGURED` in production until SES lands (Stage 10), so "Forgot PIN" works end to end only in dev until then. No notifications yet (Stage 10). PIN and answers use scrypt, not argon2.
- Not tested live: one real test-mode transfer (success and failure) is still to be done by hand.

## Stage 5: Checkout and orders (5 Dec 2026)

- SQL `019_orders` (checkouts, orders per seller, items snapshot, insert-only events, `businesses.fee_mode`), `020_cart`, `021_stock_reservations` (`reserve_stock`, `settle_stock`, `release_stock`, `expire_reservations`, `restock_order_item`, all locked and revoked from clients), `022_refunds`, `023_refund_storage`, `024_webhook_events`, `025_order_settings` (`refund_window_days` 7, `refund_seller_response_days` 3; settings are now 16).
- Cart: guest cart stays in the browser, signed-in cart is saved and merged on login. `/cart/quote` prices everything on the server.
- Checkout: one Paystack payment, one order per seller, stock held for `reservationMinutes`, deducted atomically on payment. No overselling under concurrency (tested 8 buyers for 3 units, plus the SQL guard alone). Products are locked in id order before any insert, which fixed a deadlock the concurrency test found.
- Webhook with signature check, stored-first idempotency and retry. Late payments on timed-out checkouts are honoured; payments that arrive after the stock is gone are refunded in full automatically.
- Orders: buyer, guest (signed link), seller (process, ship, deliver) and admin lookup. Refunds: buyer request, seller decision, escalation, admin decision and direct refund, Paystack refund API, restock option.
- Public `GET /catalog/products/:id` for the product page. `GET /admin/summary` now includes `escalatedRefunds`.
- Jobs (server only): expire holds, reconcile checkouts, retry webhooks, auto-complete orders.
- Set the webhook URL in Paystack to `{API}/webhooks/paystack`. `SECRET_ENCRYPTION_KEY` is required to sign order links.
- Tests: 343 (was 305): fees, tokens, cursor, refund math, signature, webhook and guard HTTP, and 10 real Postgres cases.
- Not in this stage: payouts and the seller wallet (Stage 6), notifications and emails (Stage 10).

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
