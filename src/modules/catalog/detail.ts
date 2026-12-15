import { notFound } from '../../lib/errors.js';
import { ratingView } from '../../lib/rating.js';
import { db } from '../../providers/supabase/index.js';
import { loadCatalog } from '../cart/repository.js';

/** The seller block on a product page. `rating` is null until the seller has a review. */
export interface SellerBrief {
  username: string;
  storeName: string;
  logoUrl: string | null;
  kind: 'merchant' | 'lodge_agent' | 'student';
  /** The colour-coded verification badge, or null. */
  badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null;
  /** True while the business is approved and in good standing: the "Active" marker. */
  active: boolean;
  joinedAt: string;
  productCount: number;
  rating: { average: number; count: number } | null;
}

export interface ProductDetail {
  id: string;
  title: string;
  description: string | null;
  priceKobo: number;
  compareAtPriceKobo: number | null;
  condition: string;
  sku: string | null;
  tags: string[];
  coverUrl: string | null;
  media: Array<{ id: string; kind: 'image' | 'video'; url: string }>;
  status: 'active' | 'sold_out';
  /** Units that can still be bought at product level (held units already taken off). null = not counted. */
  available: number | null;
  /** True when a tracked product is at or below its alert level, so the page can show "only 3 left". */
  lowStock: boolean;
  category: { id: string; name: string; slug: string } | null;
  seller: SellerBrief;
  groups: Array<{
    id: string;
    name: string;
    required: boolean;
    values: Array<{ id: string; label: string; priceAdjustmentKobo: number; soldOut: boolean; available: number | null }>;
  }>;
}

interface Row {
  description: string | null;
  compare_at: string | null;
  condition: string;
  tags: string[];
  low: number | null;
  category_id: string;
  category_name: string | null;
  category_slug: string | null;
}

/** One live product for its page: gallery, option groups with their own stock flags, seller. Hidden products are 404. */
export async function getProductDetail(id: string): Promise<ProductDetail> {
  const cat = (await loadCatalog([id])).get(id);
  if (!cat || !cat.visible || !['active', 'sold_out'].includes(cat.status) || cat.priceKobo === null) throw notFound('Product not found');

  const [{ rows }, media, sellerRows] = await Promise.all([
    db().query<Row>(
      `select p.description, p.compare_at_price_kobo::text as compare_at, p.condition::text as condition, p.tags, p.low_stock_threshold as low,
              p.category_id, c.name as category_name, c.slug as category_slug
         from public.products p left join public.categories c on c.id = p.category_id where p.id = $1`,
      [id],
    ),
    db().query<{ id: string; kind: 'image' | 'video'; url: string }>(`select id, kind::text as kind, url from public.product_media where product_id = $1 order by sort_order, created_at, id`, [id]),
    db().query<{ kind: SellerBrief['kind']; badge: SellerBrief['badge']; status: string; joined_at: string; product_count: number; rating_avg: string | null; rating_count: number }>(
      `select b.kind::text as kind, b.badge, b.status::text as status, b.created_at::text as joined_at, b.rating_avg::text as rating_avg, b.rating_count,
              (select count(*)::int from public.products p join public.categories c on c.id = p.category_id where p.business_id = b.id and p.status in ('active', 'sold_out') and c.is_active) as product_count
         from public.businesses b where b.id = $1`,
      [cat.seller.businessId],
    ),
  ]);
  const r = rows[0];
  const sr = sellerRows.rows[0];
  if (!r || !sr) throw notFound('Product not found');

  const available = cat.trackQuantity && cat.stockQuantity !== null ? Math.max(0, cat.stockQuantity - cat.held) : null;
  return {
    id: cat.id, title: cat.title, description: r.description, priceKobo: cat.priceKobo, compareAtPriceKobo: r.compare_at === null ? null : Number(r.compare_at),
    condition: r.condition, sku: cat.sku, tags: r.tags, coverUrl: cat.coverUrl, media: media.rows, status: cat.status as 'active' | 'sold_out',
    available, lowStock: available !== null && r.low !== null && available <= r.low,
    category: r.category_slug ? { id: r.category_id, name: r.category_name ?? '', slug: r.category_slug } : null,
    seller: {
      username: cat.seller.username, storeName: cat.seller.storeName, logoUrl: cat.seller.logoUrl, kind: sr.kind, active: sr.status === 'active',
      badge: sr.badge, joinedAt: sr.joined_at, productCount: sr.product_count, rating: ratingView(sr.rating_avg, sr.rating_count),
    },
    groups: cat.groups.map((g) => ({
      id: g.id, name: g.name, required: g.required,
      values: g.values.map((v) => {
        const left = v.quantity === null ? null : Math.max(0, v.quantity - v.held);
        return { id: v.id, label: v.label, priceAdjustmentKobo: v.priceAdjustmentKobo, soldOut: left === 0, available: left };
      }),
    })),
  };
}
