-- 013_product_storage.sql
-- Public bucket for product images and the optional video. Each seller writes only inside their own folder: <uid>/...
-- The backend only accepts media URLs that point into the caller's own folder. Skipped on plain Postgres.

do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not found, skipping 013_product_storage';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('product-media', 'product-media', true, 26214400,
          array['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'video/mp4', 'video/webm'])
  on conflict (id) do update
    set public = excluded.public,
        file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  execute 'drop policy if exists "product media: own folder insert" on storage.objects';
  execute $p$create policy "product media: own folder insert" on storage.objects
    for insert to authenticated
    with check (bucket_id = 'product-media' and (storage.foldername(name))[1] = auth.uid()::text)$p$;

  execute 'drop policy if exists "product media: own folder update" on storage.objects';
  execute $p$create policy "product media: own folder update" on storage.objects
    for update to authenticated
    using (bucket_id = 'product-media' and (storage.foldername(name))[1] = auth.uid()::text)$p$;

  execute 'drop policy if exists "product media: own folder delete" on storage.objects';
  execute $p$create policy "product media: own folder delete" on storage.objects
    for delete to authenticated
    using (bucket_id = 'product-media' and (storage.foldername(name))[1] = auth.uid()::text)$p$;
end $$;
