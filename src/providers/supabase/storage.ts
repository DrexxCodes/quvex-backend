import { supabaseAdmin } from './index.js';

/** Deletes files from the product-media bucket (paths inside the bucket). Backend only: uses the service role. */
export async function removeProductMedia(paths: string[]): Promise<void> {
  if (!paths.length) return;
  const { error } = await supabaseAdmin().storage.from('product-media').remove(paths);
  if (error) throw error;
}

/** Private KYC photos. Backend only: the bucket cannot be read from a browser. */
const KYC_BUCKET = 'kyc-docs';

/** Short-lived links (default 5 minutes) so an admin can look at one review and the link is useless afterwards. */
export async function signKycDocs(paths: string[], seconds = 300): Promise<Array<string | null>> {
  if (!paths.length) return [];
  const { data, error } = await supabaseAdmin().storage.from(KYC_BUCKET).createSignedUrls(paths, seconds);
  if (error) throw error;
  const byPath = new Map((data ?? []).map((d) => [d.path, d.signedUrl]));
  return paths.map((p) => byPath.get(p) ?? null);
}

export async function removeKycDocs(paths: string[]): Promise<void> {
  if (!paths.length) return;
  const { error } = await supabaseAdmin().storage.from(KYC_BUCKET).remove(paths);
  if (error) throw error;
}
