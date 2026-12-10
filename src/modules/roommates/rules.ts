import type { RoommateAction, RoommateStatus } from './types.js';

/** What each author action may start from. */
export const TRANSITIONS: Record<RoommateAction, { from: RoommateStatus[]; to: RoommateStatus }> = {
  renew: { from: ['active', 'expired'], to: 'active' },
  fill: { from: ['active', 'pending_review'], to: 'filled' },
  remove: { from: ['active', 'pending_review', 'rejected', 'expired', 'filled'], to: 'removed' },
};

/**
 * Same-gender matching (the default): a student looking as `me` sees posts written by the same gender that would take them.
 * `own` is the poster's gender, `pref` who they want to share with.
 */
export const matchesLookingAs = (me: 'male' | 'female', own: 'male' | 'female', pref: 'male' | 'female' | 'any'): boolean => own === me && (pref === me || pref === 'any');

/** The WhatsApp message a student sends, with the post's reference so the poster knows which one. */
export const contactMessage = (ref: string, area: string): string => `Hello, I saw your roommate request on Quvex (Ref #${ref}) for ${area}. Is the bedspace still available?`;

/** Is this a date the post may use: today or later, not absurdly far away. */
export function moveInError(iso: string, today = new Date()): string | null {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return 'Pick a valid move-in date';
  const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  if (d.getTime() < start.getTime()) return 'The move-in date cannot be in the past';
  if (d.getTime() > start.getTime() + 400 * 86_400_000) return 'The move-in date is too far away';
  return null;
}
