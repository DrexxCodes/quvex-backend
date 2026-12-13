-- 045_chat.sql
-- Chat: one-to-one chats (buyer <-> seller, lodge agent, roommate poster) and group rooms of at most 10 people. Idempotent.
--
--  chat_conversations     a direct chat (exactly two people, one per pair) or a group room (2 to 10 people, a name, an optional invite code).
--                         `context` remembers the product, lodge, roommate post or store the chat was started from.
--  chat_members           who is in which chat. `id` is the public handle of a person INSIDE a chat: the app never sees another person's profile id.
--                         `visible_from` is when they joined (a new member of a room does not read what was said before).
--  chat_messages          text, an attached item (product, lodge or roommate post, stored as a snapshot) or a system line ("Ada joined").
--  chat_report_snapshots  when someone reports a person or a room, the last messages are copied here so an admin can read what happened
--                         even if the messages are deleted later. Admin only.
--
-- Who writes: the backend only (service role). People can only READ chats they are in, which is what Supabase Realtime filters on.
-- Reports reuse the `reports` table with two new targets: chat_user (target_id = profile id) and chat_room (target_id = conversation id).

-- ===================================================================================================
-- Reports: two new targets and two new reasons
-- ===================================================================================================
alter table public.reports drop constraint if exists reports_target_type_check;
alter table public.reports add constraint reports_target_type_check
  check (target_type in ('roommate_post', 'lodge', 'product', 'seller', 'chat_user', 'chat_room'));

alter table public.reports drop constraint if exists reports_reason_check;
alter table public.reports add constraint reports_reason_check
  check (reason in ('scam', 'fake', 'unsafe', 'wrong_info', 'already_taken', 'abuse', 'other', 'off_platform', 'spam'));

-- ===================================================================================================
-- Conversations
-- ===================================================================================================
create table if not exists public.chat_conversations (
  id                   uuid primary key default gen_random_uuid(),
  kind                 text not null check (kind in ('direct', 'group')),
  name                 text check (name is null or char_length(btrim(name)) between 2 and 60),
  status               text not null default 'open' check (status in ('open', 'closed')),
  created_by           uuid references public.profiles (id) on delete set null,
  -- "<smaller id>:<larger id>": one direct chat per pair, whoever starts it
  direct_key           text unique check (direct_key is null or char_length(direct_key) = 73),
  -- group rooms only: anyone signed in with the code may join while the room has space
  join_code            text unique check (join_code is null or join_code ~ '^[A-Za-z0-9]{8,24}$'),
  -- what the chat is about: { type, id, title, imageUrl, href }
  context              jsonb,
  activity_at          timestamptz not null default now(),
  last_message_at      timestamptz,
  last_message_preview text check (last_message_preview is null or char_length(last_message_preview) <= 160),
  last_message_member  uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint chat_shape_chk check (
    (kind = 'direct' and name is null and direct_key is not null and join_code is null)
    or (kind = 'group' and name is not null and direct_key is null)
  )
);

drop trigger if exists chat_conversations_set_updated_at on public.chat_conversations;
create trigger chat_conversations_set_updated_at before update on public.chat_conversations for each row execute function public.set_updated_at();

-- ===================================================================================================
-- Members
-- ===================================================================================================
create table if not exists public.chat_members (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.chat_conversations (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  role            text not null default 'member' check (role in ('admin', 'member')),
  joined_at       timestamptz not null default now(),
  -- messages older than this are not shown to this person (set again when they rejoin)
  visible_from    timestamptz not null default now(),
  last_read_at    timestamptz not null default now(),
  muted           boolean not null default false,
  left_at         timestamptz,
  -- taken out by the room admin: cannot come back with the invite code
  removed         boolean not null default false,
  unique (conversation_id, user_id)
);
create index if not exists chat_members_user_idx on public.chat_members (user_id) where left_at is null;
create index if not exists chat_members_conv_idx on public.chat_members (conversation_id) where left_at is null;

-- A room never holds more than 10 people and a direct chat never more than 2. The conversation row is locked first, so two people
-- joining the last free place at the same moment cannot both get in.
create or replace function public.chat_enforce_member_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_others integer;
begin
  if new.left_at is not null then return new; end if;
  select c.kind into v_kind from public.chat_conversations c where c.id = new.conversation_id for update;
  select count(*)::integer into v_others from public.chat_members m
   where m.conversation_id = new.conversation_id and m.left_at is null and m.id <> new.id;
  if v_kind = 'direct' and v_others >= 2 then
    raise exception 'a direct chat has two people' using errcode = 'check_violation';
  end if;
  if v_kind = 'group' and v_others >= 10 then
    raise exception 'chat_room_full' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.chat_enforce_member_limit() from public, anon, authenticated;

drop trigger if exists chat_members_limit on public.chat_members;
create trigger chat_members_limit before insert or update of left_at on public.chat_members for each row execute function public.chat_enforce_member_limit();

-- ===================================================================================================
-- Messages
-- ===================================================================================================
create table if not exists public.chat_messages (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid not null references public.chat_conversations (id) on delete cascade,
  -- the member handle, never the profile id (this row is sent to the other people in the chat over Realtime)
  sender_member_id uuid references public.chat_members (id) on delete set null,
  -- made by the sender's app so a retry after a bad connection cannot send the same message twice
  client_id        uuid,
  kind             text not null default 'text' check (kind in ('text', 'attachment', 'system')),
  body             text not null default '' check (char_length(body) <= 2000),
  -- { type: product | lodge | roommate_post, id, title, subtitle, priceKobo, priceNote, imageUrl, href }
  attachment       jsonb,
  created_at       timestamptz not null default clock_timestamp(),
  constraint chat_message_shape_chk check (
    (kind = 'text' and char_length(btrim(body)) > 0 and attachment is null)
    or (kind = 'attachment' and attachment is not null)
    or (kind = 'system' and char_length(btrim(body)) > 0 and attachment is null and sender_member_id is null)
  )
);
create index if not exists chat_messages_conv_idx on public.chat_messages (conversation_id, created_at desc, id desc);
create unique index if not exists chat_messages_client_idx on public.chat_messages (sender_member_id, client_id) where client_id is not null;

-- The chat list sorts by the last message and shows a preview, so both are kept on the conversation by the database itself.
create or replace function public.chat_after_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.chat_conversations c
     set activity_at = new.created_at,
         last_message_at = new.created_at,
         last_message_member = new.sender_member_id,
         last_message_preview = left(
           case
             when new.kind = 'attachment' and btrim(new.body) = '' then 'Shared ' || coalesce(new.attachment ->> 'title', 'an item')
             when new.kind = 'attachment' then 'Shared ' || coalesce(new.attachment ->> 'title', 'an item') || ': ' || new.body
             else new.body
           end, 160)
   where c.id = new.conversation_id;
  return null;
end;
$$;
revoke all on function public.chat_after_message() from public, anon, authenticated;

drop trigger if exists chat_messages_after_insert on public.chat_messages;
create trigger chat_messages_after_insert after insert on public.chat_messages for each row execute function public.chat_after_message();

-- ===================================================================================================
-- Evidence for reports (admin only)
-- ===================================================================================================
create table if not exists public.chat_report_snapshots (
  report_id         uuid primary key references public.reports (id) on delete cascade,
  conversation_id   uuid references public.chat_conversations (id) on delete set null,
  conversation_kind text not null check (conversation_kind in ('direct', 'group')),
  conversation_name text,
  -- everyone in the chat at that moment: [{ memberId, name, email }]
  members           jsonb not null default '[]'::jsonb,
  -- the last messages: [{ at, from, memberId, kind, body, attachment }]
  messages          jsonb not null default '[]'::jsonb,
  created_at        timestamptz not null default now()
);

-- ===================================================================================================
-- Row level security: people read only what they are in. Every write goes through the backend.
-- ===================================================================================================
alter table public.chat_conversations enable row level security;
alter table public.chat_members enable row level security;
alter table public.chat_messages enable row level security;
alter table public.chat_report_snapshots enable row level security;

drop policy if exists chat_members_select_own on public.chat_members;
create policy chat_members_select_own on public.chat_members for select to authenticated using (user_id = auth.uid());

drop policy if exists chat_conversations_select_member on public.chat_conversations;
create policy chat_conversations_select_member on public.chat_conversations for select to authenticated
  using (exists (select 1 from public.chat_members m where m.conversation_id = chat_conversations.id and m.user_id = auth.uid() and m.left_at is null));

drop policy if exists chat_messages_select_member on public.chat_messages;
create policy chat_messages_select_member on public.chat_messages for select to authenticated
  using (exists (
    select 1 from public.chat_members m
     where m.conversation_id = chat_messages.conversation_id and m.user_id = auth.uid() and m.left_at is null and chat_messages.created_at >= m.visible_from));

revoke all on public.chat_conversations, public.chat_members, public.chat_messages from anon;
revoke insert, update, delete on public.chat_conversations, public.chat_members, public.chat_messages from authenticated;
revoke all on public.chat_report_snapshots from public, anon, authenticated;

-- ===================================================================================================
-- Live messages: Supabase Realtime. Skipped on plain Postgres where the publication does not exist.
-- ===================================================================================================
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_messages') then
      alter publication supabase_realtime add table public.chat_messages;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_members') then
      alter publication supabase_realtime add table public.chat_members;
    end if;
  end if;
end $$;
