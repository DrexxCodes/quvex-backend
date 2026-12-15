import { escrowRepository } from '../escrow/repository.js';
import { roommatesRepository } from '../roommates/repository.js';
import { verificationRepository } from '../verification/repository.js';
import { moderationRepository } from '../moderation/repository.js';
import { paystackConfigService } from '../payments/paystack.service.js';
import { adminProductsRepository } from '../products/admin.repository.js';
import { refundsRepository } from '../refunds/repository.js';
import { settingsService } from '../settings/service.js';

/** Everything the admin overview needs in one call. */
export const adminService = {
  async summary() {
    const [pendingProducts, escalatedRefunds, paystack, settings, lodges, verifications, pendingRoommates, moderation, escrow] = await Promise.all([adminProductsRepository.countPending(), refundsRepository.countEscalated(), paystackConfigService.status(), settingsService.getAll(), escrowRepository.adminCounts(), verificationRepository.counts(), roommatesRepository.pendingCount(), moderationRepository.counts(), escrowRepository.heldTotals({ admin: true })]);
    return { pendingProducts, escalatedRefunds, pendingLodges: lodges.pendingLodges, openDisputes: lodges.disputed, heldEscrows: lodges.held, escrowHeldKobo: escrow.heldKobo, escrowDisputedKobo: escrow.disputedKobo, pendingVerifications: verifications.pending ?? 0, pendingRoommates, openReports: moderation.openReports, suspendedBusinesses: moderation.suspendedBusinesses, paystack: { configured: paystack.configured, mode: paystack.mode }, settings };
  },
};
