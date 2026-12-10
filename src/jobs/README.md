# jobs

Started from `server.ts` only (never `buildApp`), each under a Postgres advisory lock so several API instances never run the same sweep:

- every 1 min: mark overdue stock holds expired (availability already ignores them by time)
- every 2 min: reconcile pending checkouts older than the hold window + 5 min with Paystack (paid -> settle, unpaid or unknown -> cancel and release), and repair paid payments whose checkout never moved on
- every 1 min: retry failed or unprocessed webhook events
- every 15 min: complete delivered orders past the refund window with no open refund
