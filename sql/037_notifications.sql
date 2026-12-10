-- 037_notifications.sql
-- Stage 10: the notification centre and the delivery queue (PRD 5.14). Idempotent.
--
--  notifications   one row = one thing a person should hear about. It is BOTH the in-app inbox entry (user_id set) and the outbox for
--                  email and push: each channel has its own status, attempt counter and next-try time, so a slow SES or FCM never
--                  blocks the others and a crash never loses or repeats a message (rows are leased while being sent).
--  device_tokens   one row per browser or phone that agreed to push (FCM token), owned by a user.
--
-- Who writes: the database itself (triggers in 038 on the order, escrow, payout, approval and moderation tables, so every writer is
-- covered, whichever service made the change) and the backend (low-stock sweep, moderation). Clients can only READ their own rows.
-- A guest buyer has no account: their notification has user_id null and an explicit `email`, and is sent by email only.

create table if not exists public.notifications (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid references public.profiles (id) on delete cascade,
  -- explicit address: guest buyers, and order mails that go to the address typed at checkout. Otherwise the profile email is used at send time.
  email          extensions.citext,
  kind           text not null check (kind ~ '^[a-z_]+$' and char_length(kind) <= 60),
  title          text not null check (char_length(title) between 1 and 120),
  body           text not null default '' check (char_length(body) <= 500),
  -- an in-app path ("/orders/..."), never a full URL
  link           text check (link is null or (link ~ '^/[^/\\]' and char_length(link) <= 300)),
  -- facts the email template needs (store name, order number, amounts); no secrets
  data           jsonb not null default '{}'::jsonb,
  -- the same event can never notify the same person twice
  dedupe_key     text unique check (dedupe_key is null or char_length(dedupe_key) <= 200),
  read_at        timestamptz,
  created_at     timestamptz not null default now(),

  email_status   text not null default 'pending' check (email_status in ('pending', 'sent', 'failed', 'skipped')),
  email_attempts integer not null default 0 check (email_attempts >= 0),
  email_next_at  timestamptz not null default now(),
  email_error    text check (email_error is null or char_length(email_error) <= 300),
  email_sent_at  timestamptz,
  push_status    text not null default 'pending' check (push_status in ('pending', 'sent', 'failed', 'skipped')),
  push_attempts  integer not null default 0 check (push_attempts >= 0),
  push_next_at   timestamptz not null default now(),
  push_error     text check (push_error is null or char_length(push_error) <= 300),
  push_sent_at   timestamptz,

  constraint notifications_recipient_chk check (user_id is not null or email is not null)
);

-- The inbox: newest first, per person. Unread counts and the unread filter ride the partial index.
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc, id desc) where user_id is not null;
create index if not exists notifications_unread_idx on public.notifications (user_id) where user_id is not null and read_at is null;
-- The outbox: only rows that still have something to send.
create index if not exists notifications_email_due_idx on public.notifications (email_next_at) where email_status = 'pending';
create index if not exists notifications_push_due_idx on public.notifications (push_next_at) where push_status = 'pending';
create index if not exists notifications_purge_idx on public.notifications (created_at);

create table if not exists public.device_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles (id) on delete cascade,
  token        text not null unique check (char_length(token) between 20 and 4096),
  platform     text not null default 'web' check (platform in ('web', 'android', 'ios')),
  user_agent   text check (user_agent is null or char_length(user_agent) <= 300),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists device_tokens_user_idx on public.device_tokens (user_id);

alter table public.notifications enable row level security;
alter table public.device_tokens enable row level security;

-- A person reads their own inbox (this is also what Supabase Realtime filters on). Nobody writes through the API.
drop policy if exists notifications_select_own on public.notifications;
create policy notifications_select_own on public.notifications for select to authenticated using (user_id = auth.uid());
-- Device tokens are push credentials: the backend only.
revoke all on public.device_tokens from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------
-- queue_notification: the one way a notification is made. Returns the id, or null when the same dedupe key already exists.
-- Email goes to the profile address unless `p_email_to` is given. Guests (no user) are email only.
-- ---------------------------------------------------------------------------------------------------
create or replace function public.queue_notification(
  p_user uuid, p_kind text, p_title text, p_body text, p_link text default null, p_data jsonb default '{}'::jsonb,
  p_dedupe text default null, p_email boolean default true, p_push boolean default true, p_email_to text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_user is null and p_email_to is null then return null; end if;
  insert into public.notifications (user_id, email, kind, title, body, link, data, dedupe_key, email_status, push_status)
  values (
    p_user, p_email_to, p_kind, left(p_title, 120), left(coalesce(p_body, ''), 500), p_link, coalesce(p_data, '{}'::jsonb), p_dedupe,
    case when p_email then 'pending' else 'skipped' end,
    case when p_push and p_user is not null then 'pending' else 'skipped' end
  )
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.queue_notification(uuid, text, text, text, text, jsonb, text, boolean, boolean, text) from public, anon, authenticated;

-- Everyone who runs the platform (a handful of people): used for alerts that need a human decision.
create or replace function public.admin_user_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select id from public.profiles where role = 'admin'
$$;
revoke all on function public.admin_user_ids() from public, anon, authenticated;

-- Read notifications and finished outbox rows are kept 90 days, then deleted. Unread ones stay until read. Returns how many went.
create or replace function public.purge_notifications(p_days integer default 90, p_limit integer default 1000)
returns integer
language sql
set search_path = ''
as $$
  with gone as (
    delete from public.notifications n
     where n.ctid in (
       select x.ctid from public.notifications x
        where x.created_at < now() - make_interval(days => greatest(p_days, 1))
          and (x.read_at is not null or x.user_id is null)
          and x.email_status <> 'pending' and x.push_status <> 'pending'
        limit greatest(p_limit, 1))
    returning 1)
  select count(*)::integer from gone
$$;
revoke all on function public.purge_notifications(integer, integer) from public, anon, authenticated;

-- Live inbox and live store status: Supabase Realtime. Skipped on plain Postgres where the publication does not exist.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications') then
      alter publication supabase_realtime add table public.notifications;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'businesses') then
      alter publication supabase_realtime add table public.businesses;
    end if;
  end if;
end $$;
