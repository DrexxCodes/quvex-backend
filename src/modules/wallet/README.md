# wallet

- **Ledger first.** `ledger_entries` is insert-only; `wallets` is a cache kept by trigger. Sales, platform fees, refunds, upload fees, payouts and payout fees are posted by SQL functions called in the same transaction as the event (`fulfil`, `settle`, refund `finalize`). Posting twice does nothing.
- **Buckets** for money not yet withdrawn: `pending` (inside the hold period), `held` (released, but the order is disputed or a refund is open), `withdrawable`.
- **Withdraw a day**: `create_withdrawal` locks the wallet, links that day's entries once, checks the amount the seller saw, the minimum, the balance and the fee. Fee payer comes from the `payoutFeePayer` setting. `payoutApproval` decides whether it goes to `pending_approval` or straight to Paystack.
- **Proofs** for a withdrawal are two signed, short-lived tokens: the account check (30 min) and the PIN check (2 min, bound to the day and the request key).
- **PIN**: scrypt hash, 3 wrong tries lock for `pinLockoutMinutes`; forgot-PIN needs the 3 answers, then a one-use link delivered as a notification (in-app list plus push, never email) that only works for the signed-in seller's own store. A reset does not clear a lockout; an admin unlock does.
- **Freezes**: seller-day, global-day, payout-date. Active freezes show on the calendar and block the withdrawal.
- **Transfers**: webhook (`transfer.*`) and the `reconcile-transfers` job both end in `walletService.onTransferEvent`; failures reverse the withdrawal.
- Files: `service.ts` (seller), `admin.service.ts`, `repository.ts`, `admin.repository.ts`, `pin.*`, `rules.ts` (pure), `schema.ts`, `routes.ts`, `admin.routes.ts`.
