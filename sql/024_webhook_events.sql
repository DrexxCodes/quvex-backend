-- 024_webhook_events.sql
-- Stage 5: every Paystack webhook, stored before it is processed. Idempotent.
-- event_id is the SHA-256 of the raw body: Paystack retries a delivery with the identical body, so a retry hits the
-- unique key and is acknowledged without being processed twice. (Settling is idempotent as well, this is the first wall.)
-- The backend answers 200 as soon as the row is stored and processes it afterwards; a failed run is retried by the jobs
-- sweep (attempts, last_error) until it succeeds or reaches the attempt limit.

create table if not exists public.webhook_events (
  id           uuid primary key default gen_random_uuid(),
  provider     text not null default 'paystack',
  event_id     text not null unique check (char_length(event_id) between 16 and 128),
  event_type   text not null check (char_length(event_type) between 3 and 80),
  reference    text,
  payload      jsonb not null,
  status       text not null default 'received' check (status in ('received', 'processed', 'failed', 'ignored')),
  attempts     integer not null default 0,
  last_error   text,
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

create index if not exists webhook_events_status_idx on public.webhook_events (received_at) where status in ('received', 'failed');
create index if not exists webhook_events_reference_idx on public.webhook_events (reference) where reference is not null;

alter table public.webhook_events enable row level security;
-- Payloads hold customer emails: nobody reads this table through the API, not even an admin. The backend's own connection does.
revoke all on public.webhook_events from public, anon, authenticated;
