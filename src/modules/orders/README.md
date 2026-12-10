# orders

Reads and the order lifecycle: `paid -> processing -> shipped -> delivered -> completed` (also `cancelled`, `refunded`).

- Buyer: `GET /orders`, `GET /orders/:id`, `GET /track/:checkoutId`, `POST /orders/:id/confirm-received`. A guest passes the order link token (`x-order-token` header or `?token=`). Anyone else gets 404, never 403.
- Seller: `GET /seller/orders` (status tab, search, counts, keyset), `GET /seller/orders/:id`, `POST /seller/orders/:id/status {action: process|ship|deliver, trackingNote?}`. One step at a time; the update only matches the expected current status. An open refund blocks shipping steps.
- Admin: `GET /admin/orders/lookup?number=QV-XXXXXXXX`.
- Job: delivered orders with no open refund complete automatically after the refund window.
