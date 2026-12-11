import { describe, expect, it } from 'vitest';
import { isOwnMediaUrl, objectPathFromUrl } from '../src/modules/products/media-guard.js';

const base = 'https://proj.supabase.co';
const me = 'aaaaaaaa-0000-4000-8000-000000000002';
const other = 'aaaaaaaa-0000-4000-8000-000000000003';
const url = (uid: string, file: string) => `${base}/storage/v1/object/public/product-media/${uid}/${file}`;

describe('media URL guard', () => {
  it('accepts files in the seller\'s own folder', () => {
    expect(isOwnMediaUrl(url(me, 'a.webp'), base, me)).toBe(true);
    expect(isOwnMediaUrl(url(me, 'nested/b.webp'), `${base}/`, me)).toBe(true);
  });

  it('rejects other folders, other hosts, other buckets and anything odd', () => {
    expect(isOwnMediaUrl(url(other, 'a.webp'), base, me)).toBe(false);
    expect(isOwnMediaUrl(`https://evil.example/storage/v1/object/public/product-media/${me}/a.webp`, base, me)).toBe(false);
    expect(isOwnMediaUrl(`${base}/storage/v1/object/public/business-media/${me}/a.webp`, base, me)).toBe(false);
    expect(isOwnMediaUrl(url(me, '../x/a.webp'), base, me)).toBe(false);
    expect(isOwnMediaUrl(url(me, 'a.webp?token=1'), base, me)).toBe(false);
    expect(isOwnMediaUrl(url(me, 'a.webp#x'), base, me)).toBe(false);
    expect(isOwnMediaUrl(url(me, ''), base, me)).toBe(false);
    expect(isOwnMediaUrl(url(me, 'a.webp'), undefined, me)).toBe(false);
  });

  it('maps a public URL back to its storage path', () => {
    expect(objectPathFromUrl(url(me, 'a%20b.webp'), base)).toBe(`${me}/a b.webp`);
    expect(objectPathFromUrl('https://evil.example/x.webp', base)).toBeNull();
  });

  it('checks the business-media bucket when asked, and keeps the buckets apart', () => {
    const biz = `${base}/storage/v1/object/public/business-media/${me}/cover.webp`;
    expect(isOwnMediaUrl(biz, base, me, 'business-media')).toBe(true);
    expect(isOwnMediaUrl(biz, base, me)).toBe(false);
    expect(isOwnMediaUrl(biz.replace(me, other), base, me, 'business-media')).toBe(false);
  });
});
