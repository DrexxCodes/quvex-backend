-- 046: let a person see and sign out the devices that are logged in to their account.
-- Sessions live in Supabase Auth (auth.sessions). The backend never touches that table directly: it calls these functions,
-- which run as their owner and only ever see or change the rows of the user id they are given.
-- Deleting a session also deletes its refresh tokens (cascade), so that device cannot get a new access token.

create or replace function public.list_user_sessions(p_user uuid)
returns table (id uuid, user_agent text, ip text, created_at timestamptz, last_active_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.user_agent, host(s.ip), s.created_at, coalesce(s.refreshed_at, s.updated_at, s.created_at)
    from auth.sessions s
   where s.user_id = p_user and (s.not_after is null or s.not_after > now())
   order by coalesce(s.refreshed_at, s.updated_at, s.created_at) desc
   limit 50
$$;

-- Signs out one session of this user. Returns how many were removed (0 = not theirs or already gone).
create or replace function public.revoke_user_session(p_user uuid, p_session uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare n integer;
begin
  delete from auth.sessions where id = p_session and user_id = p_user;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Signs out every session of this user except the one they are using now.
create or replace function public.revoke_other_sessions(p_user uuid, p_keep uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare n integer;
begin
  delete from auth.sessions where user_id = p_user and id <> p_keep;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.list_user_sessions(uuid) from public, anon, authenticated;
revoke all on function public.revoke_user_session(uuid, uuid) from public, anon, authenticated;
revoke all on function public.revoke_other_sessions(uuid, uuid) from public, anon, authenticated;

-- The PIN reset link now arrives as a notification (kind pin_reset). Hiding the old ones when a new one is made keeps only the newest link visible.
create index if not exists notifications_pin_reset_idx on public.notifications (user_id) where kind = 'pin_reset' and hidden_at is null;
