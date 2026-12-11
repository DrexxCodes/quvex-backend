# catalog

Categories, sub categories and the storefront product search. Admin management of categories lives here too (`admin.*` files).

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /catalog/categories` | public | every active category with sub categories and `productCount`, one query |
| `GET /catalog/categories/:slug` | public | one category |
| `GET /catalog/products` | public, 120/min | search and filter, cursor pagination |
| `GET /catalog/recent` | public, 120/min | the 20 newest listed products for the home page; Redis cache, 5 minute expiry (`lib/cache.ts`) |
| `GET /admin/catalogue/categories` | admin | all categories including inactive |
| `POST /admin/catalogue/categories` | admin | create (slug optional) |
| `PATCH /admin/catalogue/categories/:id` | admin | edit |
| `DELETE /admin/catalogue/categories/:id` | admin | delete, refused with 409 while products use it |
| `PUT /admin/catalogue/categories/order` | admin | save drag order `{ ids: [...] }` |
| `POST /admin/catalogue/categories/:id/sub-categories` | admin | add a sub category |
| `PUT /admin/catalogue/categories/:id/sub-categories/order` | admin | save sub category order |
| `PATCH` / `DELETE /admin/catalogue/sub-categories/:id` | admin | edit, delete (409 while in use) |
| `POST /admin/catalogue/recount` | admin | rebuild every `product_count` (repair tool) |

## Query parameters for `/catalog/products`

`category` (slug), `sub` (slug, needs `category`), `q` (up to 80 chars, every word must match), `minPrice` / `maxPrice` (integer kobo),
`condition` (`new,used,refurbished`, comma list), `inStock` (`true`), `sort` (`new` default, `popular`, `price_asc`, `price_desc`), `cursor`, `limit` (1 to 50, default 20).
The response is `{ items, nextCursor }`. A cursor only works with the sort it came from.

## Rules worth knowing

- `categories.product_count` is a stored field. Never update it from application code: triggers in `sql/007_products.sql` own it.
  Counted = status `active` or `sold_out` and the business is not banned. If it ever drifts, `POST /admin/catalogue/recount` fixes it.
- Public reads show only active categories, listed products and non-banned sellers (RLS and the query both enforce it).
- Pagination is keyset, ordered by the sort column then id, so rows are never repeated or skipped while people scroll.
- Files: `routes`, `controller`, `service`, `repository`, `schema`, `types` for the public side; the same set prefixed `admin.` for management; `cursor.ts` for pagination.
