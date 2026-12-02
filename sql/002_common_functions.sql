-- 002_common_functions.sql
-- Shared helpers used by later tables. Idempotent (create or replace).

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

comment on function public.set_updated_at() is
  'BEFORE UPDATE trigger: keeps updated_at current. Attach with: create trigger ... before update on <table> for each row execute function public.set_updated_at();';

-- Money tables are insert-only. Attach this trigger to ledger_entries, escrow_events, audit_logs.
create or replace function public.forbid_update_delete()
returns trigger
language plpgsql
as $$
begin
  raise exception '% is insert-only (corrections are new entries)', tg_table_name
    using errcode = 'restrict_violation';
end;
$$;
