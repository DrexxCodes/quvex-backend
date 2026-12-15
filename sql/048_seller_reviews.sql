-- 048_seller_reviews.sql
-- Ratings and reviews of sellers. Idempotent.
--  * A buyer reviews the seller ONCE per order, after it is delivered (or completed). 1 to 5 stars, with an optional written review.
--  * The review keeps a snapshot of what was bought (product id and name) so it can show and link the product later.
--  * The seller's average lives on the business row as three small numbers, and is updated in the same statement that stores the
--    review, so reading a rating is a single column read and writing one never rescans the reviews:
--        rating_sum   total of all stars given            rating_count   how many reviews
--        rating_avg   round(rating_sum / rating_count, 1), null until the first review
--    The incremental update is  new_avg = (rating_sum + stars) / (rating_count + 1)  rounded to 1 decimal. Keeping the exact
--    sum (not the rounded average) means the average never drifts, however many reviews there are.
--  * order_auto_confirm_days: how long a delivered order waits for the buyer to confirm or complain before it is confirmed for them.

alter table public.businesses add column if not exists rating_sum integer not null default 0 check (rating_sum >= 0);
alter table public.businesses add column if not exists rating_count integer not null default 0 check (rating_count >= 0);
alter table public.businesses add column if not exists rating_avg numeric(2, 1) check (rating_avg is null or rating_avg between 1 and 5);

create table if not exists public.seller_reviews (
  id             uuid primary key default gen_random_uuid(),
  order_id       uuid not null unique references public.orders (id) on delete cascade,
  business_id    uuid not null references public.businesses (id) on delete cascade,
  reviewer_id    uuid references public.profiles (id) on delete set null,
  -- shown on the page: first name and last initial only ("Ada O."), made when the review is saved
  reviewer_name  text not null check (char_length(reviewer_name) between 1 and 60),
  rating         smallint not null check (rating between 1 and 5),
  body           text check (body is null or char_length(body) between 1 and 1000),
  -- [{ "productId": uuid | null, "title": text }] what was bought in that order
  items          jsonb not null default '[]'::jsonb,
  created_at     timestamptz not null default now()
);

create index if not exists seller_reviews_business_idx on public.seller_reviews (business_id, created_at desc, id desc);

alter table public.seller_reviews enable row level security;
-- Reviews are public, like storefronts. Writes only go through submit_seller_review (security definer).
drop policy if exists seller_reviews_select_public on public.seller_reviews;
create policy seller_reviews_select_public on public.seller_reviews for select to anon, authenticated using (true);

-- Stores a review and updates the seller's rating in one transaction. Returns jsonb:
--   { "result": "ok", "id", "average", "count" }  or  { "result": "not_found" | "not_reviewable" | "already_reviewed" }
create or replace function public.submit_seller_review(p_order uuid, p_rating integer, p_body text, p_name text, p_reviewer uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  o record;
  v_items jsonb;
  v_id uuid;
  v_avg numeric;
  v_count integer;
  v_owner uuid;
  v_username text;
begin
  if p_rating is null or p_rating not between 1 and 5 then raise exception 'rating must be 1 to 5'; end if;

  select id, business_id, status into o from public.orders where id = p_order for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if o.status not in ('delivered', 'completed') then return jsonb_build_object('result', 'not_reviewable'); end if;
  if exists (select 1 from public.seller_reviews where order_id = o.id) then return jsonb_build_object('result', 'already_reviewed'); end if;

  select coalesce(jsonb_agg(jsonb_build_object('productId', product_id, 'title', title) order by created_at, id), '[]'::jsonb)
    into v_items from public.order_items where order_id = o.id;

  insert into public.seller_reviews (order_id, business_id, reviewer_id, reviewer_name, rating, body, items)
  values (o.id, o.business_id, p_reviewer, left(btrim(p_name), 60), p_rating, nullif(btrim(coalesce(p_body, '')), ''), v_items)
  returning id into v_id;

  -- One UPDATE does the whole recalculation. Its row lock queues concurrent reviews of the same seller, and Postgres re-reads the
  -- latest sum and count after waiting, so two reviews landing together are both counted.
  update public.businesses
     set rating_sum = rating_sum + p_rating,
         rating_count = rating_count + 1,
         rating_avg = round((rating_sum + p_rating)::numeric / (rating_count + 1), 1)
   where id = o.business_id
  returning rating_avg, rating_count, owner_id, username::text into v_avg, v_count, v_owner, v_username;

  perform public.queue_notification(
    v_owner, 'review_received', 'New ' || p_rating || '-star review',
    coalesce(nullif(btrim(coalesce(p_body, '')), ''), 'A buyer rated your store ' || p_rating || ' out of 5.'),
    '/seller/@' || v_username, jsonb_build_object('reviewId', v_id, 'orderId', o.id, 'rating', p_rating),
    'review:' || v_id::text, false, true
  );

  return jsonb_build_object('result', 'ok', 'id', v_id, 'average', v_avg, 'count', v_count);
end;
$$;
revoke all on function public.submit_seller_review(uuid, integer, text, text, uuid) from public, anon, authenticated;

insert into public.platform_settings (key, value) values ('order_auto_confirm_days', '7'::jsonb) on conflict (key) do nothing;
