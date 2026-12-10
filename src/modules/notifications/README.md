# notifications

Stage 10. The `notifications` table is the in-app inbox **and** the email/push outbox. Database triggers (sql/038) queue rows in the same
transaction as the event; `service.dispatch` (job `notify-dispatch`, 15s) claims due rows with a lease, sends email (SES, prod only; local logs a preview)
and push (FCM), and retries transient failures at 1m, 5m, 15m, 1h, 3h (6 attempts, then `failed`).

Routes: `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/read {ids|all}`, `POST|DELETE /notifications/devices`.
Layout: `routes.ts`, `service.ts`, `repository.ts`, `templates.ts`, `schema.ts`, `types.ts`.
