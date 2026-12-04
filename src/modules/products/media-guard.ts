export const PRODUCT_MEDIA_BUCKET = 'product-media';

/** Public URL prefix of one seller's folder. Media a seller attaches must live under it. */
export function mediaPrefix(supabaseUrl: string, userId: string): string {
  return `${supabaseUrl.replace(/\/+$/, '')}/storage/v1/object/public/${PRODUCT_MEDIA_BUCKET}/${userId}/`;
}

/** True when `url` points at a file inside this seller's own folder. Stops hotlinking and re-using someone else's files. */
export function isOwnMediaUrl(url: string, supabaseUrl: string | undefined, userId: string): boolean {
  if (!supabaseUrl) return false;
  const prefix = mediaPrefix(supabaseUrl, userId);
  if (!url.startsWith(prefix)) return false;
  const rest = url.slice(prefix.length);
  // one clean object path: no query, fragment, or traversal
  return rest.length > 0 && !/[?#\\]/.test(rest) && !rest.split('/').some((part) => part === '..' || part === '.' || part === '');
}

/** Storage object path (inside the bucket) for a public URL we issued, or null for anything else. */
export function objectPathFromUrl(url: string, supabaseUrl: string | undefined): string | null {
  if (!supabaseUrl) return null;
  const prefix = `${supabaseUrl.replace(/\/+$/, '')}/storage/v1/object/public/${PRODUCT_MEDIA_BUCKET}/`;
  return url.startsWith(prefix) ? decodeURIComponent(url.slice(prefix.length)) : null;
}
