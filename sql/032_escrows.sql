-- 032_escrows.sql
-- Stage 8: lodge purchases held in escrow (PRD 5.9), their timeline and disputes. Idempotent.
--
-- One escrow = one lodge purchase by a signed-in buyer. The buyer pays the platform, the money sits in escrow (it is NOT in the
-- seller's ledger yet) until one of these happens, all handled by the functions in 033:
--   buyer confirms they got value           -> released to the seller (resolution buyer_confirmed)
--   the auto-release window passes          -> released to the seller (auto_release)
--   a dispute is opened                     -> frozen, an admin decides: release, partial refund or full refund
-- Statuses: pending_payment, held, disputed, released, refunded, cancelled.
-- The listing's price parts and the fee rule are copied onto the escrow at checkout, so editing the listing later changes nothing.
-- Money is integer kobo, NGN only. escrow_events is insert-only: every state change is a new, timestamped row.

-- Escrow payments share the payments table with upload fees and order payments.
alter table public.payments drop constraint if exists payments_purpose_check;
alter table public.payments add constraint payments_purpose_check check (purpose in ('upload_fee', 'order', 'lodge'));

create table if not exists public.escrows (
  id                uuid primary key default gen_random_uuid(),
  escrow_number     text not null unique,
  listing_id        uuid references public.lodge_listings (id) on delete set null,
  business_id       uuid not null references public.businesses (id) on delete restrict,
  buyer_id          uuid not null references public.profiles (id) on delete restrict,
  buyer_email       extensions.citext not null,
  payment_id        uuid not null unique references public.payments (id) on delete restrict,
  -- one random key per Pay click, so a double tap or a retry returns the same escrow
  idempotency_key   text unique check (idempotency_key is null or char_length(idempotency_key) between 8 and 100),
  status            text not null default 'pending_payment'
                      check (status in ('pending_payment', 'held', 'disputed', 'released', 'refunded', 'cancelled')),

  -- snapshot of the listing at checkout
  title             text not null,
  cover_url         text,
  location_text     text not null,
  annual_rent_kobo  bigint not null check (annual_rent_kobo > 0),
  caution_fee_kobo  bigint not null default 0 check (caution_fee_kobo >= 0),
  agency_fee_kobo   bigint not null default 0 check (agency_fee_kobo >= 0),
  subtotal_kobo     bigint not null check (subtotal_kobo > 0),
  -- snapshot of the fee rule (PRD 5.7), same maths as an order: fee = subtotal * pct + flat
  fee_mode          text not null default 'absorb' check (fee_mode in ('absorb', 'pass')),
  platform_fee_kobo bigint not null default 0 check (platform_fee_kobo >= 0),
  service_fee_kobo  bigint not null default 0 check (service_fee_kobo >= 0),
  total_kobo        bigint not null check (total_kobo > 0),

  -- the buyer's details, so the agent can reach them
  contact_name      text not null check (char_length(btrim(contact_name)) between 2 and 80),
  contact_phone     text not null check (char_length(contact_phone) between 7 and 20),
  terms_accepted_at timestamptz not null,

  -- the auto-release window in days, copied from settings at checkout; release_at is set when the payment lands
  release_days      integer not null check (release_days between 1 and 60),
  release_at        timestamptz,

  resolution        text check (resolution in ('buyer_confirmed', 'auto_release', 'admin_release', 'admin_partial_refund', 'admin_refund')),
  released_kobo     bigint not null default 0 check (released_kobo >= 0),
  refunded_kobo     bigint not null default 0 check (refunded_kobo >= 0),
  -- the Paystack refund for a buyer's share: none, pending (decided, not sent), processing (sent), done, failed (an admin can retry)
  refund_status     text not null default 'none' check (refund_status in ('none', 'pending', 'processing', 'done', 'failed')),
  refund_gateway_id text,
  refund_failure    text,
  cancel_reason     text,

  paid_at           timestamptz,
  confirmed_at      timestamptz,
  disputed_at       timestamptz,
  released_at       timestamptz,
  resolved_at       timestamptz,
  cancelled_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  constraint escrows_subtotal_chk check (subtotal_kobo = annual_rent_kobo + caution_fee_kobo + agency_fee_kobo),
  constraint escrows_total_chk check (total_kobo = subtotal_kobo + service_fee_kobo),
  constraint escrows_split_chk check (released_kobo + refunded_kobo <= total_kobo),
  constraint escrows_fee_chk check (platform_fee_kobo <= total_kobo)
);

-- A listing has at most ONE escrow with money in it. This is what stops two buyers paying for the same room.
create unique index if not exists escrows_one_active_uidx on public.escrows (listing_id) where status in ('held', 'disputed');
create index if not exists escrows_buyer_idx on public.escrows (buyer_id, created_at desc, id desc);
create index if not exists escrows_business_idx on public.escrows (business_id, created_at desc, id desc);
create index if not exists escrows_listing_idx on public.escrows (listing_id, status);
create index if not exists escrows_release_idx on public.escrows (release_at) where status = 'held';
create index if not exists escrows_pending_idx on public.escrows (created_at) where status = 'pending_payment';
create index if not exists escrows_refund_idx on public.escrows (refund_status, updated_at) where refund_status in ('pending', 'processing', 'failed');
create index if not exists escrows_status_idx on public.escrows (status, created_at desc);

drop trigger if exists escrows_set_updated_at on public.escrows;
create trigger escrows_set_updated_at before update on public.escrows for each row execute function public.set_updated_at();

-- Human numbers: LG- plus 8 characters without look-alikes (no 0, O, 1, I, L).
create or replace function public.new_escrow_number()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  bytes bytea;
  candidate text;
  i integer;
begin
  loop
    bytes := extensions.gen_random_bytes(8);
    candidate := 'LG-';
    for i in 0..7 loop
      candidate := candidate || substr(alphabet, (get_byte(bytes, i) % 31) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.escrows where escrow_number = candidate);
  end loop;
  return candidate;
end;
$$;

-- Timeline. Insert-only: a correction is a new event.
create table if not exists public.escrow_events (
  id         uuid primary key default gen_random_uuid(),
  escrow_id  uuid not null references public.escrows (id) on delete cascade,
  kind       text not null check (kind ~ '^[a-z_]+$'),
  message    text not null check (char_length(message) <= 300),
  actor_id   uuid,
  actor_role text check (actor_role is null or actor_role in ('buyer', 'seller', 'admin', 'system')),
  created_at timestamptz not null default now()
);
create index if not exists escrow_events_escrow_idx on public.escrow_events (escrow_id, created_at, id);

drop trigger if exists escrow_events_insert_only on public.escrow_events;
create trigger escrow_events_insert_only before update or delete on public.escrow_events for each row execute function public.forbid_update_delete();

-- A dispute: opened by the buyer or the seller while the money is held. Both sides add notes and evidence (dispute_messages),
-- an admin resolves it. Only one dispute can be open per escrow; a withdrawn one stays as history and the escrow can be disputed again.
create table if not exists public.disputes (
  id              uuid primary key default gen_random_uuid(),
  escrow_id       uuid not null references public.escrows (id) on delete cascade,
  opened_by       uuid,
  opened_by_role  text not null check (opened_by_role in ('buyer', 'seller')),
  reason          text not null check (char_length(btrim(reason)) between 10 and 1000),
  status          text not null default 'open' check (status in ('open', 'resolved', 'withdrawn')),
  outcome         text check (outcome in ('release', 'partial_refund', 'refund')),
  refund_kobo     bigint not null default 0 check (refund_kobo >= 0),
  resolution_note text check (resolution_note is null or char_length(resolution_note) <= 1000),
  resolved_by     uuid,
  resolved_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint disputes_resolved_chk check ((status = 'resolved') = (outcome is not null))
);
create unique index if not exists disputes_one_open_uidx on public.disputes (escrow_id) where status = 'open';
create index if not exists disputes_escrow_idx on public.disputes (escrow_id, created_at desc);
create index if not exists disputes_open_idx on public.disputes (created_at, id) where status = 'open';

drop trigger if exists disputes_set_updated_at on public.disputes;
create trigger disputes_set_updated_at before update on public.disputes for each row execute function public.set_updated_at();

create table if not exists public.dispute_messages (
  id          uuid primary key default gen_random_uuid(),
  dispute_id  uuid not null references public.disputes (id) on delete cascade,
  author_id   uuid,
  author_role text not null check (author_role in ('buyer', 'seller', 'admin')),
  body        text not null check (char_length(btrim(body)) between 1 and 2000),
  photos      text[] not null default '{}' check (cardinality(photos) <= 4),
  created_at  timestamptz not null default now()
);
create index if not exists dispute_messages_dispute_idx on public.dispute_messages (dispute_id, created_at, id);

drop trigger if exists dispute_messages_insert_only on public.dispute_messages;
create trigger dispute_messages_insert_only before update or delete on public.dispute_messages for each row execute function public.forbid_update_delete();

-- ---------------------------------------------------------------------------------------------------
-- RLS: reads only, the backend writes everything. The buyer, the seller of that lodge and admins see an escrow.
-- ---------------------------------------------------------------------------------------------------
alter table public.escrows enable row level security;
alter table public.escrow_events enable row level security;
alter table public.disputes enable row level security;
alter table public.dispute_messages enable row level security;

drop policy if exists escrows_select_buyer on public.escrows;
create policy escrows_select_buyer on public.escrows for select to authenticated using (buyer_id = auth.uid());
drop policy if exists escrows_select_seller on public.escrows;
create policy escrows_select_seller on public.escrows for select to authenticated using (
  exists (select 1 from public.businesses b where b.id = business_id and b.owner_id = auth.uid())
);
drop policy if exists escrows_select_admin on public.escrows;
create policy escrows_select_admin on public.escrows for select to authenticated using (public.is_admin());

drop policy if exists escrow_events_select on public.escrow_events;
create policy escrow_events_select on public.escrow_events for select to authenticated using (
  exists (select 1 from public.escrows e where e.id = escrow_id)   -- the escrow policies run inside this subquery
);
drop policy if exists disputes_select on public.disputes;
create policy disputes_select on public.disputes for select to authenticated using (
  exists (select 1 from public.escrows e where e.id = escrow_id)
);
drop policy if exists dispute_messages_select on public.dispute_messages;
create policy dispute_messages_select on public.dispute_messages for select to authenticated using (
  exists (select 1 from public.disputes d where d.id = dispute_id)
);

drop policy if exists payments_select_lodge_buyer on public.payments;
create policy payments_select_lodge_buyer on public.payments for select to authenticated using (purpose = 'lodge' and payer_id = auth.uid());
