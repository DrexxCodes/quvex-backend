# webhooks

`POST /webhooks/paystack`: HMAC SHA512 of the raw body (`x-paystack-signature`), checked in constant time. Wrong signature = 401 and nothing is stored.
The event is stored first (unique SHA-256 of the body, so Paystack's retries are acknowledged and skipped), then processed, and Paystack always gets 200 once stored.
A failed run is recorded (`attempts`, `last_error`) and retried by the jobs sweep, up to 8 attempts.
Handled: `charge.success` (order payments through settlement; publishing fees after an amount check), `refund.processed`, `refund.failed`. Everything else is stored and ignored.
