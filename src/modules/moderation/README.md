# moderation

Stage 10. Admin-only: store status (`approve`, `suspend`, `ban`, `restore`), the reports queue, and the audit viewer. Each change and its audit row share one transaction.

- Suspended: owner keeps orders and the dashboard, sees a live banner, cannot withdraw (wallet rules) or, with `blockPublishing`, publish. `durationDays` ends it automatically (job `moderation-sweep`).
- Banned: storefront hidden, seller area closed, only an admin restores. Restore goes to `active`, or back to `pending` if the store never passed ID approval while KYC is required.
- Reports: `dismiss`, or `takedown` (product/lodge become `rejected`, roommate post `removed`, with the note as the reason). A seller report is only marked handled; suspend from Businesses.
- Owners hear about it through the notifications triggers (sql/038); takedowns are queued here in the same transaction.
