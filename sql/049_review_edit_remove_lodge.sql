-- 049_review_edit_remove_lodge.sql
-- Builds on 048_seller_reviews.sql. Idempotent.
--  * Lodge reviews: after a lodge booking is released, the student can review the agent. A review now belongs to an order OR a lodge booking.
--  * Editing: a buyer can change their stars and words for review_edit_window_hours after posting it (0 turns editing off).
--  * Removal: an admin can remove a review (a reason is required, the reviewer is told, the rating is recalculated, the removal is audited).
--    A removed review stays in the table, hidden, so the same order or booking cannot be reviewed again.

alter table public.seller_reviews alter column order_id drop not null;
alter table public.seller_reviews add column if not exists escrow_id uuid references public.escrows (id) on delete cascade;
alter table public.seller_reviews add column if not exists edited_at timestamptz;
alter table public.seller_reviews add column if not exists removed_at timestamptz;
alter table public.seller_reviews add column if not exists removed_by uuid references public.profiles (id) on delete set null;
alter table public.seller_reviews add column if not exists removed_reason text check (removed_reason is null or char_length(removed_reason) between 3 and 300);

create unique index if not exists seller_reviews_escrow_key on public.seller_reviews (escrow_id) where escrow_id is not null;
do $$ begin
  alter table public.seller_reviews add constraint seller_reviews_one_target check ((order_id is not null)::int + (escrow_id is not null)::int = 1);
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The one place a seller's rating numbers change. A delta in, the new average and count out.
--   new review: (+stars, +1)    edit: (new - old, 0)    removal: (-stars, -1)
-- The average is null again when the last review goes.
create or replace function public.adjust_business_rating(p_business uuid, p_sum_delta integer, p_count_delta integer)
returns table (avg numeric, cnt integer, owner uuid, uname text, store text)
language sql
security definer
set search_path = ''
as $$
  update public.businesses
     set rating_sum = rating_sum + p_sum_delta,
         rating_count = rating_count + p_count_delta,
         rating_avg = case when rating_count + p_count_delta <= 0 then null
                           else round((rating_sum + p_sum_delta)::numeric / (rating_count + p_count_delta), 1) end
   where id = p_business
  returning rating_avg, rating_count, owner_id, username::text, store_name;
$$;
revoke all on function public.adjust_business_rating(uuid, integer, integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- A student reviews the agent of a lodge booking. Only once the booking is released (they got the lodge, or Quvex ruled for the agent).
--   { "result": "ok", "id", "average", "count" } or { "result": "not_found" | "not_reviewable" | "already_reviewed" }
create or replace function public.submit_lodge_review(p_escrow uuid, p_rating integer, p_body text, p_name text, p_reviewer uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  e record;
  v_id uuid;
  b record;
begin
  if p_rating is null or p_rating not between 1 and 5 then raise exception 'rating must be 1 to 5'; end if;

  select id, business_id, status, listing_id, title into e from public.escrows where id = p_escrow for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if e.status <> 'released' then return jsonb_build_object('result', 'not_reviewable'); end if;
  if exists (select 1 from public.seller_reviews where escrow_id = e.id) then return jsonb_build_object('result', 'already_reviewed'); end if;

  insert into public.seller_reviews (escrow_id, business_id, reviewer_id, reviewer_name, rating, body, items)
  values (e.id, e.business_id, p_reviewer, left(btrim(p_name), 60), p_rating, nullif(btrim(coalesce(p_body, '')), ''),
          jsonb_build_array(jsonb_build_object('lodgeId', e.listing_id, 'title', e.title)))
  returning id into v_id;

  select * into b from public.adjust_business_rating(e.business_id, p_rating, 1);

  perform public.queue_notification(
    b.owner, 'review_received', 'New ' || p_rating || '-star review',
    coalesce(nullif(btrim(coalesce(p_body, '')), ''), 'A student rated you ' || p_rating || ' out of 5 for a lodge.'),
    '/seller/@' || b.uname, jsonb_build_object('reviewId', v_id, 'escrowId', e.id, 'rating', p_rating),
    'review:' || v_id::text, false, true
  );
  return jsonb_build_object('result', 'ok', 'id', v_id, 'average', b.avg, 'count', b.cnt);
end;
$$;
revoke all on function public.submit_lodge_review(uuid, integer, text, text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The buyer changes their own review, within p_window_hours of posting it (the window is measured from the first post, however often
-- they edit). Only the stars and words change; the seller's rating is adjusted by the difference.
--   { "result": "ok", "average", "count" } or { "result": "not_found" | "removed" | "window_closed" }
create or replace function public.edit_seller_review(p_review uuid, p_rating integer, p_body text, p_window_hours integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_body text := nullif(btrim(coalesce(p_body, '')), '');
  b record;
begin
  if p_rating is null or p_rating not between 1 and 5 then raise exception 'rating must be 1 to 5'; end if;

  select id, business_id, rating, body, created_at, removed_at into r from public.seller_reviews where id = p_review for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if r.removed_at is not null then return jsonb_build_object('result', 'removed'); end if;
  if p_window_hours <= 0 or now() > r.created_at + make_interval(hours => p_window_hours) then return jsonb_build_object('result', 'window_closed'); end if;

  if r.rating is distinct from p_rating or r.body is distinct from v_body then
    update public.seller_reviews set rating = p_rating, body = v_body, edited_at = now() where id = r.id;
    select * into b from public.adjust_business_rating(r.business_id, p_rating - r.rating, 0);
    return jsonb_build_object('result', 'ok', 'average', b.avg, 'count', b.cnt);
  end if;
  select rating_avg, rating_count into b from public.businesses where id = r.business_id;
  return jsonb_build_object('result', 'ok', 'average', b.rating_avg, 'count', b.rating_count);
end;
$$;
revoke all on function public.edit_seller_review(uuid, integer, text, integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- An admin removes a review. The rating is recalculated, the audit log gets a row (on the store's history), and the reviewer is told why.
--   { "result": "ok", "average", "count" } or { "result": "not_found" | "already_removed" }
create or replace function public.remove_seller_review(p_review uuid, p_admin uuid, p_admin_email text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  b record;
  v_reason text := btrim(p_reason);
begin
  if v_reason is null or char_length(v_reason) not between 3 and 300 then raise exception 'a reason of 3 to 300 characters is required'; end if;

  select id, business_id, order_id, escrow_id, reviewer_id, rating, removed_at into r from public.seller_reviews where id = p_review for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if r.removed_at is not null then return jsonb_build_object('result', 'already_removed'); end if;

  update public.seller_reviews set removed_at = now(), removed_by = p_admin, removed_reason = v_reason where id = r.id;
  select * into b from public.adjust_business_rating(r.business_id, -r.rating, -1);

  insert into public.audit_logs (actor_id, actor_email, action, entity_type, entity_id, details)
  values (p_admin, p_admin_email, 'review.remove', 'business', r.business_id::text,
          jsonb_build_object('reviewId', r.id, 'rating', r.rating, 'reason', v_reason, 'orderId', r.order_id, 'escrowId', r.escrow_id));

  if r.reviewer_id is not null then
    perform public.queue_notification(
      r.reviewer_id, 'review_removed', 'Your review was removed',
      'Quvex removed your review of ' || b.store || '. Reason: ' || v_reason,
      case when r.order_id is not null then '/orders/' || r.order_id::text else '/account/lodges/' || r.escrow_id::text end,
      jsonb_build_object('reviewId', r.id), 'review_removed:' || r.id::text, false, true
    );
  end if;
  return jsonb_build_object('result', 'ok', 'average', b.avg, 'count', b.cnt);
end;
$$;
revoke all on function public.remove_seller_review(uuid, uuid, text, text) from public, anon, authenticated;

-- the public list hides removed reviews: keep it fast
create index if not exists seller_reviews_business_live_idx on public.seller_reviews (business_id, created_at desc, id desc) where removed_at is null;

insert into public.platform_settings (key, value) values ('review_edit_window_hours', '48'::jsonb) on conflict (key) do nothing;
