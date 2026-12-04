-- 018_product_review.sql
-- Stage 4: what the approval queue and the upload fee need on products. Idempotent.
--  * submitted_at: when the product entered pending_review (set by trigger), the queue shows oldest first
--  * reviewed_at / reviewed_by: the admin decision
--  * upload_payment_id: the paid publishing fee that covers this listing. One fee covers the listing for its lifetime
--    (rejected then resubmitted, paused then resumed, archived then restored are not charged again). A duplicate is a new listing.

alter table public.products add column if not exists submitted_at timestamptz;
alter table public.products add column if not exists reviewed_at timestamptz;
alter table public.products add column if not exists reviewed_by uuid;
alter table public.products add column if not exists upload_payment_id uuid references public.payments (id) on delete set null;

create index if not exists products_review_queue_idx on public.products (submitted_at, id) where status = 'pending_review';
create index if not exists products_upload_payment_idx on public.products (upload_payment_id) where upload_payment_id is not null;

-- Entering review stamps the time and wipes the previous decision. Going live from a rejection wipes the old reason.
create or replace function public.products_track_review()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'pending_review' and (tg_op = 'INSERT' or old.status is distinct from 'pending_review') then
    new.submitted_at := now();
    new.reviewed_at := null;
    new.reviewed_by := null;
    new.rejection_reason := null;
  end if;
  if tg_op = 'UPDATE' and old.status = 'rejected' and new.status in ('active', 'sold_out') then
    new.rejection_reason := null;
  end if;
  return new;
end;
$$;

drop trigger if exists products_review_track on public.products;
create trigger products_review_track
  before insert or update of status on public.products
  for each row execute function public.products_track_review();
