# cart

Prices a cart and saves it for signed-in buyers. The browser only ever sends `{ productId, quantity, valueIds[] }`; every price, stock check and fee is computed here.

- `POST /cart/quote` (open, rate limited): current prices, stock, per-line issues (`unavailable`, `sold_out`, `insufficient_stock`, `missing_option`, `invalid_option`, `own_product`), grouped per seller with fees.
- `GET /cart`, `PUT /cart`, `POST /cart/merge` (signed in): the saved cart. Guests keep theirs in the browser; on login the browser merges it in (quantities add up, capped at 99, at most 50 lines).
- `pricing.ts` is pure (`priceLine`, `buildQuote`); `repository.ts` loads products, option values and live holds in three queries. Checkout reuses `priceLines` inside its own transaction.
