-- 017_payments.sql
-- Stage 4: the payments table, first used for the product upload (publishing) fee. Idempotent.
-- Stage 5 extends it for order payments (new purpose value, order link, guest checkout) with a new numbered file.
-- Money is integer kobo, NGN only. A reference is unique across everything, which is what makes webhooks and the
-- verify fallback idempotent: settling the same reference twice changes nothing.

create table if not exists public.payments (
  id                uuid primary key default gen_random_uuid(),
  reference         text not null unique check (char_length(reference) between 8 and 100),
  purpose           text not null check (purpose in ('upload_fee')),
  status            text not null default 'pending' check (status in ('pending', 'paid', 'failed')),
  amount_kobo       bigint not null check (amount_kobo > 0),
  currency          text not null default 'NGN' check (currency = 'NGN'),
  email             extensions.citext not null,
  payer_id          uuid references public.profiles (id) on delete set null,
  business_id       uuid references public.businesses (id) on delete set null,
  product_id        uuid references public.products (id) on delete set null,
  authorization_url text,
  gateway_status    text,
  paid_at           timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint payments_paid_has_date check (status <> 'paid' or paid_at is not null)
);

create index if not exists payments_product_idx on public.payments (product_id, status);
create index if not exists payments_business_idx on public.payments (business_id, created_at desc);
create index if not exists payments_status_idx on public.payments (status, created_at) where status = 'pending';

drop trigger if exists payments_set_updated_at on public.payments;
create trigger payments_set_updated_at
  before update on public.payments
  for each row execute function public.set_updated_at();

alter table public.payments enable row level security;

drop policy if exists payments_select_owner on public.payments;
create policy payments_select_owner on public.payments
  for select to authenticated using (
    exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
  );

drop policy if exists payments_select_admin on public.payments;
create policy payments_select_admin on public.payments
  for select to authenticated using (public.is_admin());

-- No insert, update or delete policies: every payment is written by the backend.
