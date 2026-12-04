-- 016_platform_secrets.sql
-- Stage 4: encrypted secrets entered in the admin dashboard (Paystack keys). Idempotent.
-- The backend encrypts with AES-256-GCM before the value reaches this table (key: SECRET_ENCRYPTION_KEY), so the
-- database only ever holds ciphertext. `hint` is a masked display value ("sk_live_••••••••3f9a") so the admin screen
-- never needs to decrypt. RLS is on with NO policies, and every grant is revoked: only the backend's own database
-- connection can read this table. The browser can never read it, even for an admin.

create table if not exists public.platform_secrets (
  name       text primary key check (name ~ '^[a-z][a-z0-9_]{2,59}$'),
  ciphertext text not null check (char_length(ciphertext) between 20 and 4000),
  hint       text not null check (char_length(hint) between 4 and 60),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

drop trigger if exists platform_secrets_set_updated_at on public.platform_secrets;
create trigger platform_secrets_set_updated_at
  before update on public.platform_secrets
  for each row execute function public.set_updated_at();

alter table public.platform_secrets enable row level security;
revoke all on public.platform_secrets from public, anon, authenticated;
