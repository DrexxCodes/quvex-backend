# analytics

Seller dashboard numbers (Stage 7). Read only.

- `GET /seller/analytics/overview?from&to` (Lagos days, `YYYY-MM-DD`; default last 30 days, max 366, a future `to` is clamped to today).
- Source is `ledger_entries` (`sale`, `platform_fee`, `refund`, `refund_fee_reversal`, grouped by `sale_day`), so totals match the wallet calendar to the kobo. Orders, items, categories and top products come from the orders they belong to.
- The previous period is the same length ending the day before `from`; the dashboard shows the change against it.
- Categories keep the top 5 and fold the rest into "Other". Money is integer kobo.
- Known quirk: the ledger records a sale when it is paid, so a cancelled order still counts until a refund posts.
