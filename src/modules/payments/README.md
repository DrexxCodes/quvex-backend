# payments

Stage 4: Paystack setup and the product publishing fee. Stage 5 adds order payments, webhooks and refunds to this module.

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /admin/paystack` | admin | which keys are saved (masked hints), test or live |
| `POST /admin/paystack/test` | admin | **Test Connection**: `{ secretKey?, publicKey? }` (saved key when omitted) answers `valid`, `invalid`, `unreachable` or `not_configured` plus `mode` |
| `PUT /admin/paystack/keys` | admin | save `publicKey`, `secretKey`, `webhookSecret` (any subset) |
| `POST /seller/products/:id/upload-payment` | seller | start the publishing fee checkout, returns the Paystack URL |
| `POST /seller/products/:id/upload-payment/verify` | seller | `{ reference }`, settle after returning from Paystack |

## Keys

- Encrypted with AES-256-GCM (`lib/crypto.ts`) before they reach `platform_secrets`. Needs `SECRET_ENCRYPTION_KEY` (32+ characters); without it saving answers 503 `SECRETS_NOT_CONFIGURED`.
- Never returned by any endpoint. The admin screen only gets a masked hint (`sk_live_••••••••3f9a`). The table has no RLS policies and no grants: only the backend connection can read it.
- A secret key is checked with Paystack (`GET /balance`) before saving. Rejected: 422 `PAYSTACK_KEY_INVALID`. Paystack unreachable: 503 `PAYSTACK_UNREACHABLE`, nothing saved. Public and secret must be the same mode (422 `PAYSTACK_MODE_MISMATCH`).
- Every save is audited (`paystack.keys_update`: names and mode, never values).
- Paystack signs webhooks with the secret key itself. `paystack_webhook_secret` exists for the case where a separate one is wanted.

## Publishing (upload) fee

1. Admin turns it on (needs a saved secret key and a fee of at least NGN 100).
2. Seller publishes a draft or rejected product: `POST /seller/products/:id/status` answers **402 `PAYMENT_REQUIRED`** with `details.amountKobo`.
3. `upload-payment` creates a pending `payments` row and a Paystack transaction (callback: `APP_URL/dashboard/products/:id/edit`). An open checkout for the same product and amount is reused for 30 minutes.
4. After paying, the app calls `verify`. Paystack must say `success` for **exactly** the stored amount in NGN, otherwise the payment is marked failed and nothing is credited. Success sets `products.upload_payment_id`.
5. The seller publishes again and goes live, or to review when approvals are on.

One fee covers a listing for its lifetime: a rejection and resubmit, a pause and resume, or an archive and restore are not charged again. A duplicate is a new listing.
`paymentsRepository.settle(reference)` is idempotent and is what the Stage 5 `charge.success` webhook will call, so a seller who never returns is still credited.
Not yet: the platform-revenue ledger entry (the ledger arrives in Stage 6, which will post paid `upload_fee` payments to it).
