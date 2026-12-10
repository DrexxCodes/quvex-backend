-- 025_order_settings.sql
-- Stage 5: two refund rules an admin can change without a deploy. Defaults match the registry
-- (modules/settings/registry.ts); tests/stage4.db.test.ts checks the two lists stay identical. Idempotent.
--  refund_window_days           how long after payment (or delivery, when later) a buyer may ask for a refund. Also how long a
--                               delivered order waits before it completes by itself.
--  refund_seller_response_days  how long a seller has to answer before the buyer may escalate to an admin.

insert into public.platform_settings (key, value) values
  ('refund_window_days',          '7'::jsonb),
  ('refund_seller_response_days', '3'::jsonb)
on conflict (key) do nothing;
