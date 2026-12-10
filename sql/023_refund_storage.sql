-- 023_refund_storage.sql
-- Refund evidence photos (up to 3 per request). A public bucket where a signed-in buyer writes only inside their own
-- folder: <uid>/... The backend only accepts photo URLs that point into the caller's own folder. Guests cannot upload
-- (no account, no folder). Skipped on plain Postgres.

do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not found, skipping 023_refund_storage';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('refund-evidence', 'refund-evidence', true, 5242880, array['image/webp', 'image/jpeg', 'image/png'])
  on conflict (id) do update
    set public = excluded.public,
        file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  execute 'drop policy if exists "refund evidence: own folder insert" on storage.objects';
  execute $p$create policy "refund evidence: own folder insert" on storage.objects
    for insert to authenticated
    with check (bucket_id = 'refund-evidence' and (storage.foldername(name))[1] = auth.uid()::text)$p$;

  execute 'drop policy if exists "refund evidence: own folder delete" on storage.objects';
  execute $p$create policy "refund evidence: own folder delete" on storage.objects
    for delete to authenticated
    using (bucket_id = 'refund-evidence' and (storage.foldername(name))[1] = auth.uid()::text)$p$;
end $$;
