# verification

KYC and badges (PRD 5.16): **Verified Student**, **Verified Merchant**, **Verified Lodge Agent**, and **Alumni / NYSC**.

- A person applies for the one badge that fits them: their store's kind, or Student if they have no store. Documents: a student document (ID, smart card, fees receipt) or a government ID (NIN, driver's licence, voter's card, passport), a **live selfie** (taken in the page with the camera, no file picker), and for merchants a shop address or CAC photo, for lodge agents office or caretaker details. The person must accept the privacy notice.
- Photos go to the **private** `kyc-docs` bucket (insert-only into your own folder; nobody can read or list from a browser). The backend makes ~5 minute signed links for the admin review screen.
- Approve: badge on the person and their store (denormalised on `profiles.badge` and `businesses.badge`, so public queries need no join), and a store waiting for KYC goes `pending -> active` (suspended or banned stores are not switched back on). Reject: a reason is required and the person can resubmit. Both are audited and decide once even if two admins click together.
- With `kycRequiredSellers` off, new stores are active at once. A Verified Student opening a student store skips a second review.
- **NDPR:** after a decision the person (or an admin) can delete the photos in one click; otherwise a job deletes them `kycPurgeDays` (default 30) after the decision. Pending photos are never deleted. Only the decision, badge and dates stay. A failed storage delete leaves the photos and is retried.
- Alumni: a Verified Student can switch to Alumni and move their location to a hub, state or campus.
- Clients can never write a badge (profile trigger).
SQL: `sql/035_verification.sql`. Job: `sweepVerification` (every 15 min).
