# sellers

Public storefront reads (Stage 7). No auth, edge cached, 120 requests a minute.

- `GET /catalog/sellers/:username` returns `{seller}`: store name, logo, banner, bio, kind, `active`, joined date, live product count, sold count, `rating` (null until reviews ship). A leading `@` and any case are accepted. Banned stores answer 404; pending or suspended stores still show.
- `GET /catalog/sellers/:username/products?q&sort&cursor&limit`: the catalogue query scoped to this seller (`ProductFilters.seller`), so ranking, stock rules and the cursor are identical to site wide browsing. Default 20 per page, max 50.
