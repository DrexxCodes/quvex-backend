# inventory

Stock levels and their history (Stage 3 data layer; the seller inventory API is Stage 7, reservations and sale deductions are Stage 5).

- Table `inventory_movements`: one row per change (`initial`, `restock`, `adjustment`, `sale`, `reservation_release`) with the delta and the quantity after. Rows are never edited; Stage 7 reads them through the history endpoint.
- SQL function `public.set_stock(product, variation_value_or_null, quantity, kind, note, actor)` is the **only** way stock changes. It locks the row (`for update`), writes the movement and, for tracked products, flips `active` to `sold_out` at zero and back on restock from zero. Not callable by `anon` or `authenticated`.
- `repository.ts` wraps it for the backend (`inventoryRepository.setStock`) and picks the movement kind (`movementKind`). Always call it on the transaction client of the surrounding write.
- Low stock: `products.low_stock_threshold`. A product is "low" when tracked, live and `stock <= threshold`. Alerts are in `low_stock_alerts`: triggers open one row when stock reaches the threshold and resolve it when stock rises above it, so a sale below the line never repeats the alert. Email and push read them with `claim_low_stock_alerts` in Stage 10.

## Seller API (Stage 7, `requireSeller`)

- `GET /seller/inventory?filter=all|low|out|untracked&q&limit&cursor`: items, `nextCursor`, `counts`. Each item lists only options that have their own count, and units held by open checkouts.
- `GET /seller/inventory/alerts`: open alerts.
- `GET /seller/inventory/products/:id/movements?limit&cursor`: history, newest first.
- `PATCH /seller/inventory/stock` body `{updates:[{productId, variationValueId?, quantity, note?}]}` (1 to 100): all or nothing in one transaction. 404 for another seller's product, 422 `NOT_TRACKED`, 422 `OPTION_NOT_COUNTED`, 400 on duplicates.
