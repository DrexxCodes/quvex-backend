# refunds

- Buyer (account or order link) asks inside the refund window (`refundWindowDays`, from delivery else payment): `POST /orders/:id/refunds`. Units held by an open request cannot be claimed twice (the order row is locked while claiming).
- Seller decides within `refundSellerResponseDays`: `POST /seller/refunds/:id/decision` approve (optionally restock) or reject with a reason.
- Buyer can escalate after a seller rejection or silence: `POST /refunds/:id/escalate`.
- Admin: `GET /admin/refunds?queue=needs_decision|open|history`, `POST /admin/refunds/:id/decision`, `POST /admin/orders/:id/refund` (direct, not held to the window). All audited.
- Approval claims the request into `processing` first, then asks Paystack for the refund. Paystack refusing it sends a buyer request back to where it was, and an admin or system refund to `failed` (admin queue, retry by approving again). The webhook (`refund.processed` / `refund.failed`) finishes it.
- Money: goods at unit price, plus the service fee in proportion; the refund that completes the order returns every remaining kobo.
- Guests cannot attach photos (evidence uploads need an account).
