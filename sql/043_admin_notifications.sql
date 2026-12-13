-- 043_admin_notifications.sql
-- Admin messages, deleting from the inbox, and links that may leave the app. Idempotent.
--
--  * notifications.hidden_at   "delete" in the inbox hides the row instead of removing it, so a message whose email or push has not gone out
--                              yet is still delivered. The inbox, the unread count and read-all ignore hidden rows; the purge job removes them
--                              (a week after hiding, once nothing is pending).
--  * notifications.link        may now be an https URL (an admin can point a message at any page), still never javascript: or a bare host.
--  * admin_broadcasts          one row per admin message, for the history on the admin page: who sent what to whom, and how it went.
--
-- Push tokens do NOT live here any more: they are in Firestore (collection pushDevices), see src/modules/notifications/devices.ts.
-- public.device_tokens is left in place and unused; it can be dropped once every environment runs this version.

alter table public.notifications add column if not exists hidden_at timestamptz;

create index if not exists notifications_visible_idx on public.notifications (user_id, created_at desc, id desc) where user_id is not null and hidden_at is null;
create index if not exists notifications_hidden_purge_idx on public.notifications (hidden_at) where hidden_at is not null;

alter table public.notifications drop constraint if exists notifications_link_check;
alter table public.notifications add constraint notifications_link_check check (
  link is null
  or (link ~ '^/[^/\\]' and char_length(link) <= 300)
  or (link ~ '^https://[^\s/?#]+[^\s]*$' and char_length(link) <= 500)
);

-- Unread counts only ever look at what the person can still see.
drop index if exists public.notifications_unread_idx;
create index if not exists notifications_unread_idx on public.notifications (user_id) where user_id is not null and read_at is null and hidden_at is null;

-- Purge: as before, plus hidden rows after 7 days. Rows with an email or push still waiting are never removed.
create or replace function public.purge_notifications(p_days integer default 90, p_limit integer default 1000)
returns integer
language sql
set search_path = ''
as $$
  with gone as (
    delete from public.notifications n
     where n.ctid in (
       select x.ctid from public.notifications x
        where ((x.created_at < now() - make_interval(days => greatest(p_days, 1)) and (x.read_at is not null or x.user_id is null))
               or x.hidden_at < now() - interval '7 days')
          and x.email_status <> 'pending' and x.push_status <> 'pending'
        limit greatest(p_limit, 1))
    returning 1)
  select count(*)::integer from gone
$$;
revoke all on function public.purge_notifications(integer, integer) from public, anon, authenticated;

create table if not exists public.admin_broadcasts (
  id             uuid primary key default gen_random_uuid(),
  sent_by        uuid references public.profiles (id) on delete set null,
  sent_by_email  text,
  audience       text not null check (audience in ('user', 'buyers', 'sellers', 'staff', 'all')),
  target_user_id uuid references public.profiles (id) on delete set null,
  target_email   text,
  title          text not null check (char_length(title) between 1 and 120),
  body           text not null check (char_length(body) between 1 and 500),
  link           text,
  in_app         boolean not null default true,
  recipients     integer not null default 0 check (recipients >= 0),
  push_devices   integer not null default 0 check (push_devices >= 0),
  push_sent      integer not null default 0 check (push_sent >= 0),
  push_error     text check (push_error is null or char_length(push_error) <= 300),
  created_at     timestamptz not null default now()
);
create index if not exists admin_broadcasts_created_idx on public.admin_broadcasts (created_at desc, id desc);

-- Admin only, through the backend.
alter table public.admin_broadcasts enable row level security;
revoke all on public.admin_broadcasts from public, anon, authenticated;
