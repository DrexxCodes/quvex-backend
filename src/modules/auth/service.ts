import { settingsService } from '../settings/service.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { authRepository } from './repository.js';
import { RESERVED_USERNAMES, USERNAME_RE } from './schema.js';
import type { Business, OnboardInput, Profile } from './types.js';

export const authService = {
  async me(userId: string): Promise<{ user: Profile; business: Business | null }> {
    const [user, business] = await Promise.all([authRepository.getProfile(userId), authRepository.getBusinessByOwner(userId)]);
    if (!user) throw notFound('Profile not found');
    return { user, business };
  },

  async updateMe(userId: string, patch: { fullName?: string | undefined; phone?: string | null | undefined }) {
    const user = await authRepository.updateProfile(userId, patch);
    if (!user) throw notFound('Profile not found');
    return user;
  },

  async checkUsername(raw: string): Promise<{ available: boolean; reason: string | null }> {
    const username = raw.replace(/^@/, '').toLowerCase();
    if (!USERNAME_RE.test(username)) return { available: false, reason: 'Use 3 to 30 letters, numbers or underscores' };
    if (RESERVED_USERNAMES.has(username)) return { available: false, reason: 'That name is reserved' };
    if (await authRepository.usernameTaken(username)) return { available: false, reason: 'That username is taken' };
    return { available: true, reason: null };
  },

  async onboardSeller(userId: string, input: OnboardInput): Promise<Business> {
    if (RESERVED_USERNAMES.has(input.username)) throw badRequest('That username is reserved');
    const result = await authRepository.createBusiness(userId, input, (await settingsService.getAll()).kycRequiredSellers);
    if (result.ok) return result.business;
    switch (result.reason) {
      case 'username_taken':
        throw conflict('That username is taken');
      case 'has_business':
        throw conflict('You already have a business profile');
      case 'admin':
        throw forbidden('Admin accounts cannot open a store');
      default:
        throw new AppError(404, 'NOT_FOUND', 'Profile not found');
    }
  },
};
