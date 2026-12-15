# checkout

One Paystack payment for a whole cart, split into one order per seller.

- `POST /checkout` (signed in only: guests get 401; admins refused): in ONE transaction it locks the products (id order, before any insert, so two buyers cannot deadlock), reprices, plans one order per seller, writes the payment, checkout, orders, items and events, and takes stock holds with `reserve_stock`. Then it opens Paystack. If Paystack fails the checkout is cancelled and the holds released. The same `idempotencyKey` returns the same payment page.
- `POST /checkout/verify`: asks Paystack where the payment stands; a 404 from Paystack means "not paid yet".
- `settlement.ts` is the single function both the webhook and verify call. It is safe to run any number of times, in any order, at once:
  paid -> payment paid, stock deducted, orders paid (`fulfil`); short on stock -> orders cancelled and the buyer refunded in full; failed -> holds released.
- The amount and currency Paystack reports must equal the checkout total, otherwise nothing is credited and `payment.amount_mismatch` is audited.
- Money is integer kobo. Minimum order is NGN 100 (`MIN_ORDER_KOBO`). `POST /checkout/verify` stays public (the Paystack return page). Orders from before this change keep their guest order link, a stateless HMAC token (`modules/orders/access.ts`).
