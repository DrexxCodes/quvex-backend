-- 014_audit_logs.sql
-- Stage 4: the admin audit trail. Insert-only (UPDATE and DELETE are blocked by trigger). Idempotent.
-- Stage 4 writes settings, Paystack key and approval actions here. Stage 10 adds the viewer screen and the remaining actions.
-- actor_id has no foreign key on purpose: deleting an account must never be blocked by, or rewrite, its history.

create table if not exists public.audit_logs (
  id           uuid primary key default gen_random_uuid(),
  actor_id     uuid,
  actor_email  text,
  action       text not null check (action ~ '^[a-z_]+(\.[a-z_]+)+$'),
  entity_type  text not null check (char_length(entity_type) between 1 and 40),
  entity_id    text check (entity_id is null or char_length(entity_id) <= 100),
  details      jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);

create index if not exists audit_logs_created_idx on public.audit_logs (created_at desc, id desc);
create index if not exists audit_logs_entity_idx on public.audit_logs (entity_type, entity_id, created_at desc);
create index if not exists audit_logs_actor_idx on public.audit_logs (actor_id, created_at desc);

drop trigger if exists audit_logs_insert_only on public.audit_logs;
create trigger audit_logs_insert_only
  before update or delete on public.audit_logs
  for each row execute function public.forbid_update_delete();

alter table public.audit_logs enable row level security;

-- Only admins can read. Nobody writes through the API: the backend inserts with its own connection.
drop policy if exists audit_logs_select_admin on public.audit_logs;
create policy audit_logs_select_admin on public.audit_logs
  for select to authenticated using (public.is_admin());
