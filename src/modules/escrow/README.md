# escrow

A student pays for a lodge; the money sits in escrow (NOT in the agent's ledger) until it is released or refunded.

```
pending_payment ──paid──▶ held ──confirm / auto-release──▶ released ─▶ agent ledger (sale + platform_fee, hold period applies)
                           │
                           └──dispute──▶ disputed ──admin──▶ released | released (partial) + refund | refunded
```

- **Account required.** Guests get 401 on `POST /lodges/checkout`. Admins cannot buy. Agents cannot buy their own lodge.
- **One buyer wins a lodge.** The listing row is locked while a booking starts; another student paying gets a `reservationMinutes` hold (409 `LODGE_RESERVED`). If two still both pay, `fund_escrow` lets one in and the other is refunded in full (`listing_taken`).
- **Money enters the ledger only on release.** A full refund never touches the ledger. A partial refund posts only the agent's kept share, with the platform fee in proportion (floor, never above the fee).
- **Release paths:** buyer taps *Confirm I got value*; the window (`lodgeAutoReleaseDays`) ends (job, every 5 min); admin decides a dispute for the agent. Disputed escrows are never auto-released.
- **Disputes:** buyer or agent opens while `held`; both add notes and photos; whoever opened can withdraw (clock gets at least a day); an admin resolves (release / partial refund / full refund) with a note. Audited.
- **Refunds** are decided in SQL first, then sent to Paystack. `refund_status`: `pending → processing → done`, or `failed` (admin Retry). Only one caller can claim a refund, so it is never sent twice. Webhook `refund.processed` / `refund.failed` finish it.
- **Idempotent everywhere:** every state change is a locked SQL function that re-checks status (`sql/033_escrow_functions.sql`); webhook, verify page and reconcile job all call `settleEscrow`.
- Timeline = `escrow_events` (insert-only). Dispute thread = `dispute_messages` (insert-only).

Files: `rules.ts` (what each side may do: pure) · `repository.ts` · `service.ts` · `settlement.ts` · `refund.ts` · `views.ts` (what each side sees: the buyer never sees the platform fee, the agent's phone only shows after payment) · `routes.ts`.
Job: `sweepLodges` in `src/jobs` (auto-release, close unpaid bookings, send stuck refunds, expire listings).
