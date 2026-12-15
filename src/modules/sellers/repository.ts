import { ratingView } from '../../lib/rating.js';
import { db } from '../../providers/supabase/index.js';
import type { SellerProfile } from './types.js';

interface Row {
  id: string;
  username: string;
  store_name: string;
  logo_url: string | null;
  banner_url: string | null;
  bio: string | null;
  kind: SellerProfile['kind'];
  status: string;
  joined_at: string;
  badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null;
  product_count: number;
  sold_count: string;
  rating_avg: string | null;
  rating_count: number;
}

export const sellersRepository = {
  /** A public storefront. Banned businesses do not exist for shoppers; pending and suspended ones still show their page. */
  async getPublic(username: string): Promise<SellerProfile | null> {
    const { rows } = await db().query<Row>(
      `select b.id, b.username::text as username, b.store_name, b.logo_url, b.banner_url, b.bio, b.kind::text as kind, b.badge, b.status::text as status, b.created_at::text as joined_at, b.rating_avg::text as rating_avg, b.rating_count,
              (select count(*)::int from public.products p join public.categories c on c.id = p.category_id
                where p.business_id = b.id and p.status in ('active', 'sold_out') and c.is_active) as product_count,
              (select coalesce(sum(p.sales_count), 0)::text from public.products p where p.business_id = b.id) as sold_count
         from public.businesses b
        where b.username = $1 and b.status <> 'banned'`,
      [username],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id, username: r.username, storeName: r.store_name, logoUrl: r.logo_url, bannerUrl: r.banner_url, bio: r.bio, kind: r.kind, badge: r.badge, active: r.status === 'active',
      joinedAt: r.joined_at, productCount: r.product_count, soldCount: Number(r.sold_count), rating: ratingView(r.rating_avg, r.rating_count),
    };
  },
};
