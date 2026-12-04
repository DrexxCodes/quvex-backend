import { paystackConfigService } from '../payments/paystack.service.js';
import { adminProductsRepository } from '../products/admin.repository.js';
import { settingsService } from '../settings/service.js';

/** Everything the admin overview needs in one call. */
export const adminService = {
  async summary() {
    const [pendingProducts, paystack, settings] = await Promise.all([adminProductsRepository.countPending(), paystackConfigService.status(), settingsService.getAll()]);
    return { pendingProducts, paystack: { configured: paystack.configured, mode: paystack.mode }, settings };
  },
};
