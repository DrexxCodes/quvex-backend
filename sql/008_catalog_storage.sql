-- 008_catalog_storage.sql
-- Public bucket for category images. Only admins may write. Skipped on plain Postgres (no storage schema).

do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not found, skipping 008_catalog_storage';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('catalog-media', 'catalog-media', true, 3145728,
          array['image/jpeg', 'image/png', 'image/webp', 'image/avif'])
  on conflict (id) do update
    set public = excluded.public,
        file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  execute 'drop policy if exists "catalog media: admin insert" on storage.objects';
  execute $p$create policy "catalog media: admin insert" on storage.objects
    for insert to authenticated
    with check (bucket_id = 'catalog-media' and public.is_admin())$p$;

  execute 'drop policy if exists "catalog media: admin update" on storage.objects';
  execute $p$create policy "catalog media: admin update" on storage.objects
    for update to authenticated
    using (bucket_id = 'catalog-media' and public.is_admin())$p$;

  execute 'drop policy if exists "catalog media: admin delete" on storage.objects';
  execute $p$create policy "catalog media: admin delete" on storage.objects
    for delete to authenticated
    using (bucket_id = 'catalog-media' and public.is_admin())$p$;
end $$;
