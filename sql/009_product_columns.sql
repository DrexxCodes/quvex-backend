-- 009_product_columns.sql
-- Stage 3: lets a product exist as an incomplete draft, and adds the seller-facing columns. Idempotent.
-- Drafts may have no category or price yet. Anything that is not a draft or archived must have both.

alter table public.products alter column category_id drop not null;
alter table public.products alter column price_kobo drop not null;

do $$ begin
  alter table public.products add constraint products_publishable_chk
    check (status in ('draft', 'archived') or (category_id is not null and price_kobo is not null));
exception when duplicate_object then null;
end $$;

-- Per-product fee override. Unused until a later release; the store level setting lives on the business.
alter table public.products add column if not exists fee_mode text;
do $$ begin
  alter table public.products add constraint products_fee_mode_chk check (fee_mode is null or fee_mode in ('absorb', 'pass'));
exception when duplicate_object then null;
end $$;

-- Why an admin rejected a product (Stage 4 fills it in; the seller sees it on the edit screen).
alter table public.products add column if not exists rejection_reason text;

-- Shown on the product page instead of a shipping fee: how the seller fulfils the order.
alter table public.products add column if not exists fulfilment_note text;
do $$ begin
  alter table public.products add constraint products_fulfilment_note_chk
    check (fulfilment_note is null or char_length(fulfilment_note) <= 500);
exception when duplicate_object then null;
end $$;

create index if not exists products_business_updated_idx on public.products (business_id, updated_at desc, id desc);
