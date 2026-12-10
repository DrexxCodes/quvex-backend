-- 022_refunds.sql
-- Stage 5: refund requests (PRD 5.10.1). Idempotent.
--  buyer asks (requested) -> seller approves (processing -> refunded) or rejects (rejected)
--  rejected, or no answer in time -> buyer escalates (escalated) -> admin approves (processing) or rejects (rejected)
--  admin can also refund directly at any time (source = 'admin'), and the system refunds an order it could not fulfil (source = 'system').
-- 'processing' means Paystack accepted the refund; the refund.processed webhook moves it to 'refunded'.
-- The Paystack call lives in modules/refunds. Reversing ledger entries arrive with the ledger in Stage 6.

create table if not exists public.refund_requests (
  id                uuid primary key default gen_random_uuid(),
  order_id          uuid not null references public.orders (id) on delete cascade,
  source            text not null default 'buyer' check (source in ('buyer', 'admin', 'system')),
  requested_by      uuid,                                  -- null for guests and the system
  requester_email   extensions.citext,
  reason            text not null check (char_length(btrim(reason)) between 3 and 1000),
  photos            text[] not null default '{}' check (cardinality(photos) <= 3),
  -- [{ "orderItemId": uuid, "quantity": int }]: which items, and how many of each
  items             jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 50),
  amount_kobo       bigint not null check (amount_kobo > 0),
  status            text not null default 'requested'
                      check (status in ('requested', 'rejected', 'escalated', 'processing', 'refunded', 'failed', 'withdrawn')),
  restock           boolean not null default false,        -- put the units back on the shelf once refunded
  decided_by        uuid,
  decided_role      text check (decided_role is null or decided_role in ('seller', 'admin', 'system')),
  decision_note     text check (decision_note is null or char_length(decision_note) <= 1000),
  decided_at        timestamptz,
  escalated_at      timestamptz,
  escalation_note   text check (escalation_note is null or char_length(escalation_note) <= 1000),
  gateway_refund_id text,
  gateway_status    text,
  failure_reason    text,
  refunded_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists refund_requests_order_idx on public.refund_requests (order_id, created_at desc);
create index if not exists refund_requests_status_idx on public.refund_requests (status, created_at);
create index if not exists refund_requests_processing_idx on public.refund_requests (amount_kobo, created_at) where status = 'processing';

drop trigger if exists refund_requests_set_updated_at on public.refund_requests;
create trigger refund_requests_set_updated_at before update on public.refund_requests for each row execute function public.set_updated_at();

alter table public.refund_requests enable row level security;

drop policy if exists refund_requests_select_buyer on public.refund_requests;
create policy refund_requests_select_buyer on public.refund_requests for select to authenticated using (
  exists (select 1 from public.orders o where o.id = order_id and o.buyer_id = auth.uid())
);
drop policy if exists refund_requests_select_seller on public.refund_requests;
create policy refund_requests_select_seller on public.refund_requests for select to authenticated using (
  exists (select 1 from public.orders o join public.businesses b on b.id = o.business_id where o.id = order_id and b.owner_id = auth.uid())
);
drop policy if exists refund_requests_select_admin on public.refund_requests;
create policy refund_requests_select_admin on public.refund_requests for select to authenticated using (public.is_admin());
