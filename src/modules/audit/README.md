# audit

Stage 4 starts the audit trail: `auditRepository.record(entry, client?)` inserts into the insert-only `audit_logs` table.
Pass the transaction client so the log row commits or rolls back with the change it describes. Never put secrets in `details`.
Written so far: `settings.update`, `paystack.keys_update`, `product.approve`, `product.reject`. Stage 10 adds the viewer and the remaining actions.
