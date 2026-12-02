-- 001_extensions.sql
-- Extensions the platform relies on. Idempotent.
create schema if not exists extensions;

create extension if not exists pgcrypto with schema extensions;  -- gen_random_uuid, digest, pgp_sym_encrypt
create extension if not exists citext   with schema extensions;  -- case-insensitive usernames and emails
create extension if not exists pg_trgm  with schema extensions;  -- fuzzy product search
