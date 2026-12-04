# products

Seller product management (Stage 3). Everything needs a seller account; a seller only ever sees their own rows (other people's ids answer 404).

| Endpoint | Purpose |
|---|---|
| `GET /seller/products` | my products: `status`, `q`, `lowStock`, cursor, `limit`; returns `counts` per status for the tabs |
| `POST /seller/products` | create a **draft**. Every field is optional, `{}` is valid |
| `GET /seller/products/:id` | full product: media, variations, price range, `publishIssues` |
| `PUT /seller/products/:id` | save the whole form. Media and variations are replaced by exactly what is sent |
| `DELETE /seller/products/:id` | drafts and rejected only. Anything that has been live is archived instead |
| `POST /seller/products/:id/status` | `{ action }`: `publish`, `pause`, `mark_sold`, `archive`, `restore` |
| `POST /seller/products/:id/duplicate` | copy into a new draft |

## Rules worth knowing

- **Drafts may be incomplete.** `products.category_id` and `price_kobo` are nullable, a check forces both once the status is not `draft`/`archived`.
  A live product must stay complete: `PUT` answers 422 `PUBLISH_INCOMPLETE` with `details: [{ field, message }]`. The same rules (`readiness.ts`) feed the checklist on the form.
- **Publishing** needs an `active` or `suspended` business (suspended is blocked only when `block_publishing` is on): otherwise 403 `PUBLISH_BLOCKED`.
  Stage 4 routes `publish` through the approval toggle (`pending_review`) and the upload payment. Publishing a tracked product with 0 stock lands on `sold_out`.
- **Pricing:** `unit_price = base + sum(price_adjustment of chosen values)` (`lib/pricing.ts`, tested). Adjustments are `>= 0` integer kobo. `priceRange` is the lowest and highest price a buyer can pay.
- **Media** is identified by URL and must point into the seller's own folder of the `product-media` bucket (`media-guard.ts`). Max 8 photos and 1 video. The first photo is the cover (`products.cover_url`, kept by a trigger).
  Files no product or variation uses any more are deleted from storage after the response (failures only leave a stray file). Duplicates share files, so deletes check references first.
- **Variations:** groups and values keep their ids across saves; an id the product does not own is treated as new. Names are unique per product, labels per group (case-insensitive).
- **Stock** only changes through the SQL function `set_stock` (see `inventory`). Per-variation quantities count only while `trackQuantity` is on; when off, stock numbers sent are ignored and stored values are kept.
- Status changes are compare-and-set: a stale tab gets 409 instead of overwriting.
- Files: `routes`, `controller`, `service`, `repository`, `schema`, `types`, plus `readiness.ts`, `media-guard.ts`, `cursor.ts`.
