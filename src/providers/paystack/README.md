# Paystack provider

Stage 4 and 5. A `PaymentProvider` wrapper: initialize, verify, refund, transfer recipient, transfer,
resolve account, bank list, balance. Keys are read from `platform_secrets` (decrypted server-side),
never from env.
