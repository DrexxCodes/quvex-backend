import { db } from '../../providers/supabase/index.js';
import type { SeriesPoint, TopProduct, Totals } from './types.js';

const SALE_KINDS = `('sale', 'platform_fee', 'refund', 'refund_fee_reversal')`;
/** Orders that count as sales: paid, and not cancelled afterwards. The paid day is the Africa/Lagos calendar day. */
const PAID_DAY = `(o.paid_at at time zone 'Africa/Lagos')::date`;
const COUNTED = `o.paid_at is not null and o.status not in ('pending_payment', 'cancelled')`;

const n = (v: string | number | null | undefined) => Number(v ?? 0);

/** Money comes from the ledger (the source of truth the wallet uses), so these numbers always agree with the sales calendar. */
export const analyticsRepository = {
  async totals(businessId: string, from: string, to: string): Promise<Totals> {
    const [ledger, items] = await Promise.all([
      db().query<{ gross: string; fee: string; refunds: string; fee_rev: string; orders: string }>(
        `select coalesce(sum(amount_kobo) filter (where kind = 'sale'), 0)::text as gross,
                coalesce(-sum(amount_kobo) filter (where kind = 'platform_fee'), 0)::text as fee,
                coalesce(-sum(amount_kobo) filter (where kind = 'refund'), 0)::text as refunds,
                coalesce(sum(amount_kobo) filter (where kind = 'refund_fee_reversal'), 0)::text as fee_rev,
                count(*) filter (where kind = 'sale')::text as orders
           from public.ledger_entries
          where business_id = $1 and sale_day between $2::date and $3::date and kind in ${SALE_KINDS}`,
        [businessId, from, to],
      ),
      db().query<{ items: string }>(
        `select coalesce(sum(i.quantity - i.refunded_quantity), 0)::text as items
           from public.order_items i join public.orders o on o.id = i.order_id
          where o.business_id = $1 and ${COUNTED} and ${PAID_DAY} between $2::date and $3::date`,
        [businessId, from, to],
      ),
    ]);
    const l = ledger.rows[0]!;
    const gross = n(l.gross);
    const fees = n(l.fee) - n(l.fee_rev);
    const refunds = n(l.refunds);
    const orders = n(l.orders);
    return { grossKobo: gross, feesKobo: fees, refundsKobo: refunds, netKobo: gross - fees - refunds, orders, itemsSold: n(items.rows[0]?.items), averageOrderKobo: orders ? Math.round(gross / orders) : 0 };
  },

  /** One point per Lagos day in the range, zero filled, so the chart never has holes. */
  async series(businessId: string, from: string, to: string): Promise<SeriesPoint[]> {
    const { rows } = await db().query<{ day: string; gross: string; fee: string; refunds: string; fee_rev: string; orders: string }>(
      `with days as (select d::date as day from generate_series($2::date, $3::date, interval '1 day') d),
            agg as (
              select sale_day,
                     coalesce(sum(amount_kobo) filter (where kind = 'sale'), 0) as gross,
                     coalesce(-sum(amount_kobo) filter (where kind = 'platform_fee'), 0) as fee,
                     coalesce(-sum(amount_kobo) filter (where kind = 'refund'), 0) as refunds,
                     coalesce(sum(amount_kobo) filter (where kind = 'refund_fee_reversal'), 0) as fee_rev,
                     count(*) filter (where kind = 'sale') as orders
                from public.ledger_entries
               where business_id = $1 and sale_day between $2::date and $3::date and kind in ${SALE_KINDS}
               group by sale_day)
       select days.day::text as day, coalesce(a.gross, 0)::text as gross, coalesce(a.fee, 0)::text as fee, coalesce(a.refunds, 0)::text as refunds,
              coalesce(a.fee_rev, 0)::text as fee_rev, coalesce(a.orders, 0)::text as orders
         from days left join agg a on a.sale_day = days.day order by days.day`,
      [businessId, from, to],
    );
    return rows.map((r) => ({ day: r.day, grossKobo: n(r.gross), netKobo: n(r.gross) - (n(r.fee) - n(r.fee_rev)) - n(r.refunds), orders: n(r.orders) }));
  },

  async orderStatus(businessId: string, from: string, to: string): Promise<Array<{ status: string; count: number }>> {
    const { rows } = await db().query<{ status: string; count: number }>(
      `select o.status::text as status, count(*)::int as count
         from public.orders o
        where o.business_id = $1 and o.paid_at is not null and o.status <> 'pending_payment' and ${PAID_DAY} between $2::date and $3::date
        group by o.status order by count desc, o.status`,
      [businessId, from, to],
    );
    return rows;
  },

  /** Item sales per category. Products deleted since the sale fall under "Other". */
  async categorySales(businessId: string, from: string, to: string): Promise<Array<{ name: string; revenueKobo: number }>> {
    const { rows } = await db().query<{ name: string; revenue: string }>(
      `select coalesce(c.name, 'Other') as name, sum(i.line_total_kobo)::text as revenue
         from public.order_items i
         join public.orders o on o.id = i.order_id
         left join public.products p on p.id = i.product_id
         left join public.categories c on c.id = p.category_id
        where o.business_id = $1 and ${COUNTED} and ${PAID_DAY} between $2::date and $3::date
        group by coalesce(c.name, 'Other')`,
      [businessId, from, to],
    );
    return rows.map((r) => ({ name: r.name, revenueKobo: n(r.revenue) }));
  },

  async topProducts(businessId: string, from: string, to: string, limit: number): Promise<TopProduct[]> {
    const { rows } = await db().query<{ product_id: string | null; title: string; cover: string | null; units: string; revenue: string }>(
      `select i.product_id, (array_agg(i.title order by o.paid_at desc))[1] as title, (array_agg(i.cover_url order by o.paid_at desc))[1] as cover,
              sum(i.quantity - i.refunded_quantity)::text as units, sum(i.line_total_kobo)::text as revenue
         from public.order_items i join public.orders o on o.id = i.order_id
        where o.business_id = $1 and ${COUNTED} and ${PAID_DAY} between $2::date and $3::date
        group by coalesce(i.product_id::text, i.title), i.product_id
        order by sum(i.line_total_kobo) desc, 2
        limit $4`,
      [businessId, from, to, limit],
    );
    return rows.map((r) => ({ productId: r.product_id, title: r.title, coverUrl: r.cover, units: n(r.units), revenueKobo: n(r.revenue) }));
  },
};
