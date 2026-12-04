# inventory

Stock levels and their history (Stage 3 data layer; the seller inventory screen is Stage 7, reservations and sale deductions are Stage 5).

- Table `inventory_movements`: one row per change (`initial`, `restock`, `adjustment`, later `sale` and `reservation_release`) with the delta and the quantity after. Rows are never edited; the table has no API of its own yet.
- SQL function `public.set_stock(product, variation_value_or_null, quantity, kind, note, actor)` is the **only** way stock changes. It locks the row (`for update`), writes the movement and, for tracked products, flips `active` to `sold_out` at zero and back on restock from zero. Not callable by `anon` or `authenticated`.
- `repository.ts` wraps it for the backend (`inventoryRepository.setStock`) and picks the movement kind (`movementKind`). Always call it on the transaction client of the surrounding write.
- Low stock: `products.low_stock_threshold`. A product is "low" when tracked, live and `stock <= threshold`. The once-per-crossing alert (in-app, push, email) arrives with Stage 7 and Stage 10.
