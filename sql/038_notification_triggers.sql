-- 038_notification_triggers.sql
-- Stage 10: who hears about what (PRD 5.10, 5.8.1, 5.8.2, 5.8.4, 5.9, 5.16 and section 3). Idempotent.
--
-- Notifications are made by triggers on the tables that already record every change (order_events, escrow_events, withdrawals,
-- payout_freezes, pin_attempts, businesses, verifications, reports and the approval statuses). That way no writer can forget to notify
-- and a notification can never exist for a change that rolled back: it is inserted in the same transaction.
-- Delivery (email, push) is done later by the outbox job, never from inside the database.
--
-- Kinds (the email templates in the backend are keyed by these):
--   orders    order_confirmed order_new order_processing order_shipped order_delivered order_completed order_cancelled
--   refunds   refund_requested refund_approved refund_rejected refund_escalated refund_refunded   (+ admin_refund_escalated)
--   lodges    escrow_paid escrow_new escrow_released escrow_dispute escrow_dispute_withdrawn escrow_resolved escrow_refund_sent escrow_listing_taken (+ admin_dispute)
--   money     payout_started payout_completed payout_failed payout_frozen payout_unfrozen pin_locked pin_reset_locked (+ admin_payout_pending)
--   store     business_suspended business_banned business_restored
--   reviews   product_approved product_rejected lodge_approved lodge_rejected roommate_approved roommate_rejected roommate_expired lodge_expired
--             verification_approved verification_rejected report_reviewed
--   stock     low_stock

-- ===================================================================================================
-- Orders and refunds: one trigger on the order timeline
-- ===================================================================================================
create or replace function public.notify_order_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  o record;
  v_total text;
  v_data jsonb;
  v_buyer_link text;
  v_title text;
  v_body text;
  v_kind text;
  v_buyer boolean := false;
  v_seller boolean := false;
  v_admin boolean := false;
begin
  if new.kind not in ('paid', 'order_processing', 'order_shipped', 'order_delivered', 'order_completed', 'cancelled',
                      'refund_requested', 'refund_approved', 'refund_rejected', 'refund_escalated', 'refunded') then
    return null;
  end if;

  select ord.id, ord.order_number, ord.buyer_id, ord.buyer_email::text as buyer_email, ord.business_id, ord.total_kobo, ord.checkout_id,
         ord.tracking_note, ord.cancel_reason, c.contact_name, b.owner_id, b.store_name
    into o
    from public.orders ord
    join public.checkouts c on c.id = ord.checkout_id
    join public.businesses b on b.id = ord.business_id
   where ord.id = new.order_id;
  if not found then return null; end if;

  v_total := public.naira_text(o.total_kobo);
  v_buyer_link := case when o.buyer_id is not null then '/orders/' || o.id::text else null end;
  v_data := jsonb_build_object('orderId', o.id, 'orderNumber', o.order_number, 'checkoutId', o.checkout_id, 'storeName', o.store_name, 'totalKobo', o.total_kobo,
                               'contactName', o.contact_name, 'trackingNote', o.tracking_note);

  -- the party that did it already knows: a buyer's own refund request does not notify the buyer, a seller's own decision not the seller
  case new.kind
    when 'paid' then
      v_kind := 'order_confirmed'; v_buyer := true; v_seller := true;
    when 'order_processing' then v_kind := new.kind; v_buyer := true;
    when 'order_shipped' then v_kind := new.kind; v_buyer := true;
    when 'order_delivered' then v_kind := new.kind; v_buyer := true;
    when 'order_completed' then v_kind := new.kind; v_buyer := new.actor_role is distinct from 'buyer' and new.actor_role is distinct from 'guest'; v_seller := true;
    when 'cancelled' then v_kind := 'order_cancelled'; v_buyer := o.cancel_reason = 'out_of_stock_after_payment';
    when 'refund_requested' then
      v_kind := new.kind; v_seller := true; v_buyer := new.actor_role not in ('buyer', 'guest');
    when 'refund_approved' then v_kind := new.kind; v_buyer := true; v_seller := new.actor_role is distinct from 'seller';
    when 'refund_rejected' then v_kind := new.kind; v_buyer := true; v_seller := new.actor_role is distinct from 'seller';
    when 'refund_escalated' then v_kind := new.kind; v_seller := true; v_admin := true;
    when 'refunded' then v_kind := 'refund_refunded'; v_buyer := true; v_seller := true;
  end case;

  -- ----- the buyer (an account, or a guest with only an email address)
  if v_buyer and (o.buyer_id is not null or o.buyer_email is not null) then
    v_title := case v_kind
      when 'order_confirmed' then 'Order ' || o.order_number || ' confirmed'
      when 'order_processing' then o.store_name || ' is preparing your order'
      when 'order_shipped' then 'Your order ' || o.order_number || ' is on its way'
      when 'order_delivered' then 'Your order ' || o.order_number || ' was delivered'
      when 'order_completed' then 'Order ' || o.order_number || ' is complete'
      when 'order_cancelled' then 'Order ' || o.order_number || ' was cancelled'
      when 'refund_requested' then 'Refund started for ' || o.order_number
      when 'refund_approved' then 'Refund approved for ' || o.order_number
      when 'refund_rejected' then 'Refund declined for ' || o.order_number
      else 'Refund sent for ' || o.order_number end;
    v_body := case v_kind
      when 'order_confirmed' then 'Your payment of ' || v_total || ' to ' || o.store_name || ' was received. We will tell you as it moves.'
      when 'order_shipped' then new.message || coalesce('. ' || nullif(o.tracking_note, ''), '')
      else new.message end;
    perform public.queue_notification(o.buyer_id, v_kind, v_title, v_body, v_buyer_link, v_data || '{"audience":"buyer"}'::jsonb, 'oe:' || new.id::text || ':buyer', true, true, o.buyer_email);
  end if;

  -- ----- the seller
  if v_seller then
    v_title := case v_kind
      when 'order_confirmed' then 'New order ' || o.order_number
      when 'order_completed' then 'Order ' || o.order_number || ' is complete'
      when 'refund_requested' then 'Refund requested on ' || o.order_number
      when 'refund_approved' then 'Refund approved on ' || o.order_number
      when 'refund_rejected' then 'Refund declined on ' || o.order_number
      when 'refund_escalated' then 'Refund escalated on ' || o.order_number
      else 'Refund sent on ' || o.order_number end;
    v_body := case v_kind
      when 'order_confirmed' then v_total || ' from ' || o.contact_name || '. Open it and start preparing the order.'
      else new.message end;
    perform public.queue_notification(o.owner_id, case when v_kind = 'order_confirmed' then 'order_new' else v_kind end, v_title, v_body, '/dashboard/orders', v_data || '{"audience":"seller"}'::jsonb, 'oe:' || new.id::text || ':seller');
  end if;

  -- ----- the admins (a decision is waiting for them)
  if v_admin then
    perform public.queue_notification(a, 'admin_refund_escalated', 'Refund escalated: ' || o.order_number, o.store_name || ' / ' || o.buyer_email || '. ' || new.message, '/admin/refunds', v_data,
                                       'oe:' || new.id::text || ':admin:' || a::text, false, true)
       from public.admin_user_ids() a;
  end if;
  return null;
end;
$$;
drop trigger if exists order_events_notify on public.order_events;
create trigger order_events_notify after insert on public.order_events for each row execute function public.notify_order_event();

-- ===================================================================================================
-- Lodge escrow: one trigger on the escrow timeline
-- ===================================================================================================
create or replace function public.notify_escrow_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  e record;
  v_data jsonb;
  v_buyer boolean := false;
  v_seller boolean := false;
  v_admin boolean := false;
  v_title_b text;
  v_title_s text;
  v_kind text;
begin
  if new.kind not in ('paid', 'released', 'dispute_opened', 'dispute_withdrawn', 'dispute_resolved', 'refund_sent', 'listing_taken') then
    return null;
  end if;
  select es.id, es.escrow_number, es.buyer_id, es.buyer_email::text as buyer_email, es.title, es.total_kobo, b.owner_id, b.store_name
    into e
    from public.escrows es join public.businesses b on b.id = es.business_id
   where es.id = new.escrow_id;
  if not found then return null; end if;

  v_data := jsonb_build_object('escrowId', e.id, 'escrowNumber', e.escrow_number, 'title', e.title, 'totalKobo', e.total_kobo, 'storeName', e.store_name);

  case new.kind
    when 'paid' then
      v_kind := 'escrow_paid'; v_buyer := true; v_seller := true;
      v_title_b := 'Payment held in escrow: ' || e.title; v_title_s := 'A student paid for ' || e.title;
    when 'released' then
      v_kind := 'escrow_released'; v_buyer := true; v_seller := true;
      v_title_b := 'Escrow released for ' || e.title; v_title_s := 'Escrow released: ' || e.title;
    when 'dispute_opened' then
      v_kind := 'escrow_dispute'; v_admin := true;
      v_buyer := new.actor_role is distinct from 'buyer'; v_seller := new.actor_role is distinct from 'seller';
      v_title_b := 'A dispute was opened on ' || e.title; v_title_s := v_title_b;
    when 'dispute_withdrawn' then
      v_kind := 'escrow_dispute_withdrawn';
      v_buyer := new.actor_role is distinct from 'buyer'; v_seller := new.actor_role is distinct from 'seller';
      v_title_b := 'Dispute withdrawn on ' || e.title; v_title_s := v_title_b;
    when 'dispute_resolved' then
      v_kind := 'escrow_resolved'; v_buyer := true; v_seller := true;
      v_title_b := 'Dispute decided on ' || e.title; v_title_s := v_title_b;
    when 'refund_sent' then
      v_kind := 'escrow_refund_sent'; v_buyer := true;
      v_title_b := 'Refund sent for ' || e.title;
    else
      v_kind := 'escrow_listing_taken'; v_buyer := true;
      v_title_b := 'This lodge was taken first: ' || e.title;
  end case;

  if v_buyer then
    perform public.queue_notification(e.buyer_id, v_kind, v_title_b, new.message, '/account/lodges/' || e.id::text, v_data || '{"audience":"buyer"}'::jsonb, 'ee:' || new.id::text || ':buyer', true, true, e.buyer_email);
  end if;
  if v_seller then
    perform public.queue_notification(e.owner_id, case when v_kind = 'escrow_paid' then 'escrow_new' else v_kind end, v_title_s, new.message, '/dashboard/lodge-bookings/' || e.id::text, v_data || '{"audience":"seller"}'::jsonb, 'ee:' || new.id::text || ':seller');
  end if;
  if v_admin then
    perform public.queue_notification(a, 'admin_dispute', 'Dispute to decide: ' || e.title, e.escrow_number || ' / ' || e.store_name || '. ' || new.message, '/admin/escrow/' || e.id::text, v_data,
                                       'ee:' || new.id::text || ':admin:' || a::text, false, true)
       from public.admin_user_ids() a;
  end if;
  return null;
end;
$$;
drop trigger if exists escrow_events_notify on public.escrow_events;
create trigger escrow_events_notify after insert on public.escrow_events for each row execute function public.notify_escrow_event();

-- ===================================================================================================
-- Payouts (PRD 5.8.1): initiated and finished; admins are told when a manual approval is waiting
-- ===================================================================================================
create or replace function public.notify_withdrawal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  b record;
  v_data jsonb;
  v_day text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return null; end if;
  select owner_id, store_name into b from public.businesses where id = new.business_id;
  if not found then return null; end if;
  v_day := to_char(new.sale_day, 'FMDD Mon YYYY');
  v_data := jsonb_build_object('withdrawalId', new.id, 'saleDay', new.sale_day, 'amountKobo', new.amount_kobo, 'payoutKobo', new.payout_kobo, 'bankName', new.bank_name, 'storeName', b.store_name);

  if tg_op = 'INSERT' and new.status in ('processing', 'pending_approval') then
    perform public.queue_notification(b.owner_id, 'payout_started', 'Withdrawal started: ' || public.naira_text(new.payout_kobo),
      'Your sales of ' || v_day || ' are on their way to ' || new.bank_name || case when new.status = 'pending_approval' then '. A Quvex admin will approve it shortly.' else '.' end,
      '/dashboard/wallet', v_data, 'wd:' || new.id::text || ':started');
    if new.status = 'pending_approval' then
      perform public.queue_notification(a, 'admin_payout_pending', 'Payout waiting for approval', b.store_name || ': ' || public.naira_text(new.payout_kobo) || ' for ' || v_day, '/admin/money', v_data,
                                        'wd:' || new.id::text || ':admin:' || a::text, false, true)
        from public.admin_user_ids() a;
    end if;
  elsif tg_op = 'UPDATE' and new.status = 'success' then
    perform public.queue_notification(b.owner_id, 'payout_completed', 'Payout complete: ' || public.naira_text(new.payout_kobo),
      public.naira_text(new.payout_kobo) || ' for ' || v_day || ' has reached ' || new.bank_name || '.', '/dashboard/wallet', v_data, 'wd:' || new.id::text || ':success');
  elsif tg_op = 'UPDATE' and new.status in ('failed', 'reversed', 'rejected') then
    perform public.queue_notification(b.owner_id, 'payout_failed', 'Withdrawal ' || case new.status when 'rejected' then 'declined' else 'did not go through' end,
      'The ' || public.naira_text(new.amount_kobo) || ' for ' || v_day || ' is back in your wallet and can be withdrawn again.' || coalesce(' Reason: ' || nullif(new.failure_reason, ''), ''),
      '/dashboard/wallet', v_data, 'wd:' || new.id::text || ':' || new.status);
  end if;
  return null;
end;
$$;
drop trigger if exists withdrawals_notify on public.withdrawals;
create trigger withdrawals_notify after insert or update of status on public.withdrawals for each row execute function public.notify_withdrawal();

-- ===================================================================================================
-- PIN lock (PRD 5.8.2): the moment a lock starts, the seller gets an email and a push
-- ===================================================================================================
create or replace function public.notify_pin_lock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  b record;
  v_until text;
begin
  if new.locked_until is null or new.locked_until <= now() then return null; end if;
  if tg_op = 'UPDATE' and old.locked_until is not distinct from new.locked_until then return null; end if;
  select owner_id, store_name into b from public.businesses where id = new.business_id;
  if not found then return null; end if;
  v_until := to_char(new.locked_until at time zone 'Africa/Lagos', 'FMDD Mon HH24:MI');
  perform public.queue_notification(
    b.owner_id, case new.scope when 'pin' then 'pin_locked' else 'pin_reset_locked' end,
    case new.scope when 'pin' then 'Withdrawals are locked' else 'PIN reset is locked' end,
    case new.scope
      when 'pin' then 'Three wrong PINs were entered, so payouts are locked until ' || v_until || ' (Lagos time). If this was not you, change your password now.'
      else 'Three wrong security answers were entered, so resetting your PIN is locked until ' || v_until || ' (Lagos time). If this was not you, change your password now.' end,
    '/dashboard/wallet', jsonb_build_object('storeName', b.store_name, 'lockedUntil', new.locked_until, 'scope', new.scope),
    'lock:' || new.business_id::text || ':' || new.scope || ':' || extract(epoch from new.locked_until)::bigint::text);
  return null;
end;
$$;
drop trigger if exists pin_attempts_notify on public.pin_attempts;
create trigger pin_attempts_notify after insert or update of locked_until on public.pin_attempts for each row execute function public.notify_pin_lock();

-- ===================================================================================================
-- Payout freezes (PRD 5.8.4): a seller is told when one of THEIR days is frozen or unfrozen.
-- A payout-date freeze is shown as a banner on the wallet page instead (it touches every seller on a date, not a day of sales).
-- ===================================================================================================
create or replace function public.notify_payout_freeze()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_on boolean;
  v_day text;
begin
  if new.scope = 'payout_date' then return null; end if;
  if tg_op = 'UPDATE' then
    if not (old.lifted_at is null and new.lifted_at is not null) then return null; end if;
    v_on := false;
  else
    v_on := true;
  end if;
  v_day := to_char(new.day, 'FMDD Mon YYYY');

  for r in
    select distinct b.id as business_id, b.owner_id, b.store_name
      from public.businesses b
     where (new.scope = 'seller_day' and b.id = new.business_id)
        or (new.scope = 'global_day' and exists (select 1 from public.ledger_entries l where l.business_id = b.id and l.sale_day = new.day and l.kind = 'sale'))
  loop
    perform public.queue_notification(
      r.owner_id, case when v_on then 'payout_frozen' else 'payout_unfrozen' end,
      case when v_on then 'Payouts frozen for ' || v_day else 'Payouts open again for ' || v_day end,
      case when v_on then 'Your sales of ' || v_day || ' cannot be withdrawn for now. Reason: ' || new.reason || '. Your money is safe in your wallet.'
           else 'The freeze on your sales of ' || v_day || ' was lifted. You can withdraw them again.' end,
      '/dashboard/wallet', jsonb_build_object('freezeId', new.id, 'day', new.day, 'scope', new.scope, 'reason', new.reason, 'storeName', r.store_name),
      'pf:' || new.id::text || ':' || case when v_on then 'on' else 'off' end || ':' || r.business_id::text);
  end loop;
  return null;
end;
$$;
drop trigger if exists payout_freezes_notify on public.payout_freezes;
create trigger payout_freezes_notify after insert or update of lifted_at on public.payout_freezes for each row execute function public.notify_payout_freeze();

-- ===================================================================================================
-- Store moderation (PRD section 3): suspended, banned, restored. Approval of a waiting store is told by the verification decision.
-- ===================================================================================================
create or replace function public.notify_business_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_extra text := '';
begin
  if new.status = 'suspended' then
    if tg_op = 'UPDATE' and old.status = 'suspended' and old.status_reason is not distinct from new.status_reason
       and old.suspended_until is not distinct from new.suspended_until and old.block_publishing = new.block_publishing then
      return null;
    end if;
    if new.block_publishing then v_extra := ' or publish'; end if;
    perform public.queue_notification(
      new.owner_id, 'business_suspended', 'Your store has been suspended',
      'Reason: ' || coalesce(nullif(new.status_reason, ''), 'not given') || '. You still receive orders and can use your dashboard, but you cannot withdraw' || v_extra || '.'
        || coalesce(' The suspension ends on ' || to_char(new.suspended_until at time zone 'Africa/Lagos', 'FMDD Mon YYYY') || '.', ''),
      '/dashboard', jsonb_build_object('storeName', new.store_name, 'reason', new.status_reason, 'until', new.suspended_until, 'blockPublishing', new.block_publishing));
  elsif tg_op = 'UPDATE' and new.status = 'banned' and old.status <> 'banned' then
    perform public.queue_notification(
      new.owner_id, 'business_banned', 'Your store has been banned',
      'Reason: ' || coalesce(nullif(new.status_reason, ''), 'not given') || '. Your storefront and products are hidden and your balance is held while Quvex reviews it.',
      '/dashboard', jsonb_build_object('storeName', new.store_name, 'reason', new.status_reason));
  elsif tg_op = 'UPDATE' and old.status in ('suspended', 'banned') and new.status in ('active', 'pending') then
    perform public.queue_notification(
      new.owner_id, 'business_restored', 'Your store is back',
      case when new.status = 'active' then 'Your store was restored. Selling and withdrawals work as normal again.'
           else 'Your store was restored. It still needs ID approval before you can publish.' end,
      '/dashboard', jsonb_build_object('storeName', new.store_name));
  end if;
  return null;
end;
$$;
drop trigger if exists businesses_notify_status on public.businesses;
create trigger businesses_notify_status
  after update of status, status_reason, suspended_until, block_publishing on public.businesses
  for each row execute function public.notify_business_status();

-- ===================================================================================================
-- Reviews: approvals and rejections (products, lodges, roommate posts, ID checks) and the outcome of a report
-- ===================================================================================================
create or replace function public.notify_listing_review()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_store text;
begin
  if new.status is not distinct from old.status then return null; end if;

  if tg_table_name = 'products' then
    select owner_id, store_name into v_owner, v_store from public.businesses where id = new.business_id;
    if old.status = 'pending_review' and new.status in ('active', 'sold_out') then
      perform public.queue_notification(v_owner, 'product_approved', 'Approved: ' || new.title, 'Your product is live.', '/dashboard/products/' || new.id::text || '/edit', jsonb_build_object('storeName', v_store, 'title', new.title));
    elsif old.status = 'pending_review' and new.status = 'rejected' then
      perform public.queue_notification(v_owner, 'product_rejected', 'Not approved: ' || new.title, 'Reason: ' || coalesce(nullif(new.rejection_reason, ''), 'not given') || '. Fix it and send it again.', '/dashboard/products/' || new.id::text || '/edit', jsonb_build_object('storeName', v_store, 'title', new.title, 'reason', new.rejection_reason));
    end if;
  elsif tg_table_name = 'lodge_listings' then
    select owner_id, store_name into v_owner, v_store from public.businesses where id = new.business_id;
    if old.status = 'pending_review' and new.status = 'active' then
      perform public.queue_notification(v_owner, 'lodge_approved', 'Approved: ' || new.title, 'Your lodge is live.', '/dashboard/lodges/' || new.id::text, jsonb_build_object('storeName', v_store, 'title', new.title));
    elsif old.status = 'pending_review' and new.status = 'rejected' then
      perform public.queue_notification(v_owner, 'lodge_rejected', 'Not approved: ' || new.title, 'Reason: ' || coalesce(nullif(new.rejection_reason, ''), 'not given') || '. Fix it and send it again.', '/dashboard/lodges/' || new.id::text, jsonb_build_object('storeName', v_store, 'title', new.title, 'reason', new.rejection_reason));
    elsif old.status = 'active' and new.status = 'expired' then
      perform public.queue_notification(v_owner, 'lodge_expired', 'Expired: ' || new.title, 'Your lodge was taken off the list. Renewing is free.', '/dashboard/lodges/' || new.id::text, jsonb_build_object('storeName', v_store, 'title', new.title), null, false, true);
    end if;
  elsif tg_table_name = 'roommate_posts' then
    if old.status = 'pending_review' and new.status = 'active' then
      perform public.queue_notification(new.author_id, 'roommate_approved', 'Your roommate post is live', 'Post ' || coalesce(new.ref, '') || ' was approved.', '/account/roommates/' || new.id::text, jsonb_build_object('ref', new.ref));
    elsif old.status = 'pending_review' and new.status = 'rejected' then
      perform public.queue_notification(new.author_id, 'roommate_rejected', 'Your roommate post was not approved', 'Reason: ' || coalesce(nullif(new.rejection_reason, ''), 'not given') || '. Edit it and it goes back into review.', '/account/roommates/' || new.id::text, jsonb_build_object('ref', new.ref, 'reason', new.rejection_reason));
    elsif old.status = 'active' and new.status = 'expired' then
      perform public.queue_notification(new.author_id, 'roommate_expired', 'Your roommate post expired', 'Post ' || coalesce(new.ref, '') || ' was taken off the feed. Renewing is free.', '/account/roommates/' || new.id::text, jsonb_build_object('ref', new.ref), null, false, true);
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists products_notify_review on public.products;
create trigger products_notify_review after update of status on public.products for each row execute function public.notify_listing_review();
drop trigger if exists lodge_listings_notify_review on public.lodge_listings;
create trigger lodge_listings_notify_review after update of status on public.lodge_listings for each row execute function public.notify_listing_review();
drop trigger if exists roommate_posts_notify_review on public.roommate_posts;
create trigger roommate_posts_notify_review after update of status on public.roommate_posts for each row execute function public.notify_listing_review();

create or replace function public.notify_verification_decision()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status <> 'pending' or new.status not in ('approved', 'rejected') then return null; end if;
  if new.status = 'approved' then
    perform public.queue_notification(new.user_id, 'verification_approved', 'You are verified', 'Your ID was approved and your badge is on your profile.',
      case new.kind when 'student' then '/account/verify' else '/dashboard/verification' end, jsonb_build_object('kind', new.kind), 'vd:' || new.id::text);
  else
    perform public.queue_notification(new.user_id, 'verification_rejected', 'Your ID check was not approved', 'Reason: ' || coalesce(nullif(new.rejection_reason, ''), 'not given') || '. You can send it again.',
      case new.kind when 'student' then '/account/verify' else '/dashboard/verification' end, jsonb_build_object('kind', new.kind, 'reason', new.rejection_reason), 'vd:' || new.id::text);
  end if;
  return null;
end;
$$;
drop trigger if exists verifications_notify_decision on public.verifications;
create trigger verifications_notify_decision after update of status on public.verifications for each row execute function public.notify_verification_decision();

-- ===================================================================================================
-- Reports: tell the person who reported what came of it (in the app only: it is a thank-you, not an alert)
-- ===================================================================================================
create or replace function public.notify_report_handled()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status <> 'open' or new.status not in ('dismissed', 'actioned') then return null; end if;
  perform public.queue_notification(
    new.reporter_id, 'report_reviewed', 'We reviewed your report',
    case new.status when 'actioned' then 'Thank you. We looked into it and took action.' else 'Thank you. We looked into it and found nothing that breaks the rules.' end,
    null, jsonb_build_object('reportId', new.id, 'targetType', new.target_type), 'rp:' || new.id::text, false, false);
  return null;
end;
$$;
drop trigger if exists reports_notify_handled on public.reports;
create trigger reports_notify_handled after update of status on public.reports for each row execute function public.notify_report_handled();

-- ===================================================================================================
-- Low stock (PRD 5.5): claims the unsent alerts (each is claimed once, by one worker) and notifies the store owner in the same transaction
-- ===================================================================================================
create or replace function public.notify_low_stock(p_limit integer default 50)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  a record;
  v_n integer := 0;
  v_name text;
begin
  for a in select * from public.claim_low_stock_alerts(p_limit) loop
    select p.title into v_name from public.products p where p.id = a.product_id;
    continue when v_name is null;
    perform public.queue_notification(
      (select b.owner_id from public.businesses b where b.id = a.business_id), 'low_stock',
      case when a.quantity_at_alert = 0 then 'Out of stock: ' else 'Running low: ' end || v_name || coalesce(' (' || a.variation_label || ')', ''),
      case when a.quantity_at_alert = 0 then 'There are none left. Restock to keep selling.' else 'Only ' || a.quantity_at_alert || ' left (your alert level is ' || a.threshold || '). Restock soon.' end,
      '/dashboard/inventory',
      jsonb_build_object('productId', a.product_id, 'title', v_name, 'variation', a.variation_label, 'quantity', a.quantity_at_alert, 'threshold', a.threshold,
                         'storeName', (select b.store_name from public.businesses b where b.id = a.business_id)),
      'ls:' || a.id::text);
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;
revoke all on function public.notify_low_stock(integer) from public, anon, authenticated;
