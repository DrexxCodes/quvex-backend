import { db } from '../../providers/supabase/index.js';
import type { Payment, PaymentStatus } from './types.js';

interface PaymentRow {
  id: string;
  reference: string;
  purpose: 'upload_fee' | 'order' | 'lodge';
  status: PaymentStatus;
  amount_kobo: string;
  email: string;
  business_id: string | null;
  product_id: string | null;
  authorization_url: string | null;
}

const COLUMNS = 'id, reference, purpose, status, amount_kobo::text as amount_kobo, email::text as email, business_id, product_id, authorization_url';

const toPayment = (r: PaymentRow): Payment => ({
  id: r.id,
  reference: r.reference,
  purpose: r.purpose,
  status: r.status,
  amountKobo: Number(r.amount_kobo),
  email: r.email,
  businessId: r.business_id,
  productId: r.product_id,
  authorizationUrl: r.authorization_url,
});

export const paymentsRepository = {
  async insertPending(p: { reference: string; amountKobo: number; email: string; payerId: string; businessId: string; productId: string }): Promise<Payment> {
    const { rows } = await db().query<PaymentRow>(
      `insert into public.payments (reference, purpose, amount_kobo, email, payer_id, business_id, product_id)
       values ($1, 'upload_fee', $2, $3, $4, $5, $6) returning ${COLUMNS}`,
      [p.reference, p.amountKobo, p.email, p.payerId, p.businessId, p.productId],
    );
    return toPayment(rows[0]!);
  },

  async setAuthorizationUrl(id: string, url: string): Promise<void> {
    await db().query('update public.payments set authorization_url = $2 where id = $1', [id, url]);
  },

  async findByReference(reference: string): Promise<Payment | null> {
    const { rows } = await db().query<PaymentRow>(`select ${COLUMNS} from public.payments where reference = $1`, [reference]);
    return rows[0] ? toPayment(rows[0]) : null;
  },

  /** A still-open checkout for this product and amount, so a second click returns the same payment page instead of a second charge. */
  async findReusablePending(businessId: string, productId: string, amountKobo: number, withinMinutes: number): Promise<Payment | null> {
    const { rows } = await db().query<PaymentRow>(
      `select ${COLUMNS} from public.payments
        where business_id = $1 and product_id = $2 and purpose = 'upload_fee' and status = 'pending'
          and amount_kobo = $3 and authorization_url is not null and created_at > now() - make_interval(mins => $4)
        order by created_at desc limit 1`,
      [businessId, productId, amountKobo, withinMinutes],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  },

  async markFailed(reference: string, gatewayStatus: string): Promise<void> {
    await db().query(`update public.payments set status = 'failed', gateway_status = $2 where reference = $1 and status = 'pending'`, [reference, gatewayStatus]);
  },

  /**
   * Marks a pending payment paid and attaches the fee to its product, in one transaction. Idempotent: a payment that is
   * already paid changes nothing, so the verify fallback and (Stage 5) the webhook can both call it safely.
   * Returns the payment as it stands afterwards.
   */
  async settle(reference: string, gatewayStatus: string): Promise<Payment | null> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<PaymentRow>(
        `update public.payments set status = 'paid', paid_at = now(), gateway_status = $2
          where reference = $1 and status = 'pending' returning ${COLUMNS}`,
        [reference, gatewayStatus],
      );
      if (rows[0]?.product_id) {
        await client.query('update public.products set upload_payment_id = $1 where id = $2 and upload_payment_id is null', [rows[0].id, rows[0].product_id]);
      }
      if (rows[0] && rows[0].purpose === 'upload_fee') await client.query('select public.post_upload_fee($1)', [rows[0].id]); // platform revenue (Stage 6)
      const current = rows[0] ?? (await client.query<PaymentRow>(`select ${COLUMNS} from public.payments where reference = $1`, [reference])).rows[0];
      await client.query('commit');
      return current ? toPayment(current) : null;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
