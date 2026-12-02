-- 005_storage.sql
-- Public media bucket for logos and banners. Each user writes only inside their own folder: <uid>/...
-- Skipped silently on plain Postgres (no storage schema), so db:deploy works in local test databases.

do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not found, skipping 005_storage';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('business-media', 'business-media', true, 5242880,
          array['image/jpeg', 'image/png', 'image/webp', 'image/avif'])
  on conflict (id) do update
    set public = excluded.public,
        file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  execute 'drop policy if exists "business media: own folder insert" on storage.objects';
  execute $p$create policy "business media: own folder insert" on storage.objects
    for insert to authenticated
    with check (bucket_id = 'business-media' and (storage.foldername(name))[1] = auth.uid()::text)$p$;

  execute 'drop policy if exists "business media: own folder update" on storage.objects';
  execute $p$create policy "business media: own folder update" on storage.objects
    for update to authenticated
    using (bucket_id = 'business-media' and (storage.foldername(name))[1] = auth.uid()::text)$p$;

  execute 'drop policy if exists "business media: own folder delete" on storage.objects';
  execute $p$create policy "business media: own folder delete" on storage.objects
    for delete to authenticated
    using (bucket_id = 'business-media' and (storage.foldername(name))[1] = auth.uid()::text)$p$;
end $$;
