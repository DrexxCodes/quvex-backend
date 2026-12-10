import { config } from '../../config/index.js';
import { accessTokenFor } from '../orders/access.js';
import type { DeliveryRow } from './types.js';

export interface Rendered {
  subject: string;
  text: string;
  html: string;
  /** Mail about a store's order goes out as "<store> via Quvex"; platform mail has none. */
  store?: string | undefined;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The page the mail points to. A guest has no account, so they get their signed order-tracking link. */
export function linkFor(row: Pick<DeliveryRow, 'link' | 'data' | 'userId'>): string | null {
  const base = config.APP_URL.replace(/\/$/, '');
  if (row.link) return `${base}${row.link}`;
  const checkoutId = row.data.checkoutId;
  if (!row.userId && typeof checkoutId === 'string' && row.data.audience === 'buyer') {
    try {
      return `${base}/track/${checkoutId}?token=${accessTokenFor(checkoutId)}`;
    } catch {
      return null; // secrets unavailable: send the mail without the link
    }
  }
  return null;
}

/** Mail to a buyer about their order comes from the store. Everything else comes from Quvex. */
export function storeFor(row: Pick<DeliveryRow, 'data'>): string | undefined {
  const s = row.data.storeName;
  return row.data.audience === 'buyer' && typeof s === 'string' && s.trim() ? s : undefined;
}

export function renderEmail(row: DeliveryRow): Rendered {
  const url = linkFor(row);
  const text = [row.title, '', row.body, ...(url ? ['', url] : []), '', '— Quvex'].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#f5f5f4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:12px;padding:28px">
<tr><td><h1 style="margin:0 0 12px;font-size:18px;line-height:1.3">${esc(row.title)}</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:1.55;white-space:pre-line">${esc(row.body)}</p>
${url ? `<p style="margin:0 0 20px"><a href="${esc(url)}" style="display:inline-block;background:#1c1917;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px">Open on Quvex</a></p>` : ''}
<p style="margin:0;font-size:12px;color:#78716c">Quvex, campus commerce you can trust.</p></td></tr></table></td></tr></table></body></html>`;
  return { subject: row.title, text, html, store: storeFor(row) };
}
