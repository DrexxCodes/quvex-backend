/**
 * Where a notification sends the person: a page of the app ("/orders") or, for admin messages, any https address.
 * Never javascript:, data:, http: or a protocol-relative "//host" (which the browser would treat as another site).
 */
export function isSafeLink(link: string): boolean {
  if (link.length === 0 || link.length > 500 || /\s/.test(link)) return false;
  if (link.startsWith('/')) return link.length <= 300 && !link.startsWith('//') && !link.startsWith('/\\');
  try {
    const u = new URL(link);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hostname.includes('.');
  } catch {
    return false;
  }
}

export const isExternalLink = (link: string): boolean => link.startsWith('https://');

/** The address a push or an email opens. App paths get the site address in front. */
export const absoluteLink = (link: string | null | undefined, appUrl: string): string | undefined =>
  !link ? undefined : isExternalLink(link) ? link : `${appUrl.replace(/\/$/, '')}${link}`;
