import { supabaseAdmin } from './index.js';

/** Deletes files from the product-media bucket (paths inside the bucket). Backend only: uses the service role. */
export async function removeProductMedia(paths: string[]): Promise<void> {
  if (!paths.length) return;
  const { error } = await supabaseAdmin().storage.from('product-media').remove(paths);
  if (error) throw error;
}
