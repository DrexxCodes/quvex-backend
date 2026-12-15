import type { OwnReviewView } from '../reviews/types.js';
import { capabilities } from './rules.js';
import type { EscrowRow } from './repository.js';
import type { DisputeView, EscrowEvent, EscrowSummary, EscrowView, Party } from './types.js';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toSummary(r: EscrowRow, party: Party): EscrowSummary {
  return {
    id: r.id, number: r.escrow_number, status: r.status, title: r.title, coverUrl: r.cover_url, totalKobo: Number(r.total_kobo), createdAt: r.created_at.toISOString(),
    releaseAt: iso(r.release_at), refundStatus: r.refund_status, storeName: r.store_name, ...(party !== 'buyer' ? { buyerEmail: r.buyer_email } : {}),
  };
}

/** Who the caller is for this escrow. Null means they have no business seeing it (the caller answers 404, never 403). */
export function partyOf(r: Pick<EscrowRow, 'buyer_id' | 'owner_id'>, auth: { userId: string; role: string }): Party | null {
  if (auth.role === 'admin') return 'admin';
  if (r.buyer_id === auth.userId) return 'buyer';
  if (r.owner_id === auth.userId) return 'seller';
  return null;
}

/**
 * The whole escrow for one side. The platform fee and the agent's net are hidden from the buyer; the buyer's phone is hidden from nobody who
 * needs it (the agent must reach them); the agent's phone only shows once the money is in, so a lodge cannot be negotiated off the platform
 * before payment.
 */
export function toView(r: EscrowRow, party: Party, events: EscrowEvent[], dispute: DisputeView | null, autoReleaseDays: number, review: { view: OwnReviewView | null; canReview: boolean; canEdit: boolean }): EscrowView {
  const paid = !['pending_payment', 'cancelled'].includes(r.status);
  const fee = Number(r.platform_fee_kobo);
  const total = Number(r.total_kobo);
  return {
    ...toSummary(r, party),
    party,
    listing: { id: r.listing_id, slug: r.listing_slug, location: r.location_text },
    amounts: {
      annualRentKobo: Number(r.annual_rent_kobo), cautionFeeKobo: Number(r.caution_fee_kobo), agencyFeeKobo: Number(r.agency_fee_kobo),
      subtotalKobo: Number(r.subtotal_kobo), serviceFeeKobo: Number(r.service_fee_kobo), totalKobo: total,
    },
    feeMode: r.fee_mode,
    ...(party !== 'buyer' ? { platformFeeKobo: fee, sellerNetKobo: total - fee } : {}),
    paidAt: iso(r.paid_at), disputedAt: iso(r.disputed_at), releasedAt: iso(r.released_at), resolvedAt: iso(r.resolved_at), resolution: r.resolution,
    releasedKobo: Number(r.released_kobo), refundedKobo: Number(r.refunded_kobo), refundFailure: party === 'admin' ? r.refund_failure : null,
    agent: { storeName: r.store_name, username: r.username, logoUrl: r.logo_url, badge: r.badge, phone: paid || party !== 'buyer' ? r.agent_phone : null, whatsapp: paid || party !== 'buyer' ? r.agent_whatsapp : null },
    buyer: { name: r.contact_name, email: r.buyer_email, phone: r.contact_phone },
    events, dispute, autoReleaseDays,
    review: review.view,
    can: { ...capabilities(r.status, party, dispute, r.refund_status), review: review.canReview, editReview: review.canEdit },
  };
}
