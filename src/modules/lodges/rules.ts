import { LODGE_LIMITS } from './types.js';
import type { Availability, LodgeAction, LodgeIssue, LodgeStatus } from './types.js';

export const UNTITLED_LODGE = 'Untitled lodge';

/** The fields the readiness check looks at. A stored lodge and a form payload both fit. */
export interface Readiness {
  title: string;
  description: string;
  annualRentKobo: number;
  cautionFeeKobo: number;
  agencyFeeKobo: number;
  state: string | null;
  zone: string | null;
  imageCount: number;
}

/**
 * What is missing before a lodge can go live. Empty array = ready. Drafts may be incomplete, everything else may not.
 * The frontend runs the same rules (features/lodge/readiness.ts) to show the checklist.
 */
export function publishIssues(l: Readiness): LodgeIssue[] {
  const issues: LodgeIssue[] = [];
  const title = l.title.trim();
  if (title.length < 3 || title === UNTITLED_LODGE) issues.push({ field: 'title', message: 'Give the lodge a name (at least 3 characters)' });
  if (l.description.trim().length < LODGE_LIMITS.minDescription) issues.push({ field: 'description', message: `Describe the lodge (at least ${LODGE_LIMITS.minDescription} characters)` });
  if (l.annualRentKobo <= 0) issues.push({ field: 'rent', message: 'Set the annual rent above zero' });
  else if (l.annualRentKobo + l.cautionFeeKobo + l.agencyFeeKobo < LODGE_LIMITS.minTotalKobo) issues.push({ field: 'total', message: 'The total must be at least ₦100' });
  if (!l.state?.trim() || !l.zone?.trim()) issues.push({ field: 'location', message: 'Say where it is: the state and the lodge zone or area' });
  if (l.imageCount < LODGE_LIMITS.minPhotos) issues.push({ field: 'media', message: `Add at least ${LODGE_LIMITS.minPhotos} photos` });
  return issues;
}

/** What each action may start from. `publish` picks pending_review or active by the approval setting. */
export const TRANSITIONS: Record<LodgeAction, { from: LodgeStatus[]; to: LodgeStatus }> = {
  publish: { from: ['draft', 'rejected', 'paused'], to: 'active' },
  pause: { from: ['active'], to: 'paused' },
  mark_rented: { from: ['active', 'paused'], to: 'rented' },
  relist: { from: ['rented'], to: 'active' },
  renew: { from: ['active', 'expired'], to: 'active' },
  archive: { from: ['draft', 'pending_review', 'active', 'rejected', 'paused', 'rented', 'expired'], to: 'archived' },
  restore: { from: ['archived'], to: 'draft' },
};

/** A fresh publish (draft or rejected) goes through review when the admin turned approvals on. Resuming a paused lodge does not. */
const NEW_PUBLISH_FROM: readonly LodgeStatus[] = ['draft', 'rejected'];
export function publishTarget(status: LodgeStatus, approvalRequired: boolean): LodgeStatus {
  return approvalRequired && NEW_PUBLISH_FROM.includes(status) ? 'pending_review' : 'active';
}

/** Does going live from this status start a new listing period (new expiry date)? Resuming a paused lodge keeps its date while it is still ahead. */
export const startsNewPeriod = (from: LodgeStatus, expiresAt: Date | null, now = new Date()): boolean =>
  from !== 'paused' || !expiresAt || expiresAt.getTime() <= now.getTime();

/** What a student sees: can this lodge be paid for right now? */
export function availabilityOf(l: { status: LodgeStatus; expiresAt: Date | null }, reservedByOther: boolean, now = new Date()): Availability {
  if (l.status === 'rented') return 'rented';
  if (l.status === 'expired' || (l.expiresAt && l.expiresAt.getTime() <= now.getTime())) return 'expired';
  return reservedByOther ? 'reserved' : 'available';
}

/** Public URL slug: the title plus a short random tail so two lodges with the same name never clash. */
export function lodgeSlug(title: string, tail: string): string {
  const base = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70)
    .replace(/-+$/g, '');
  return `${base || 'lodge'}-${tail}`;
}

/** The WhatsApp message a student sends an agent. The short code at the end of the slug is the reference. */
export const contactMessageFor = (title: string, slug: string): string => `Hello, I saw your lodge "${title}" on Quvex (Ref #${slug.split('-').at(-1)?.toUpperCase()}). Is it still available? I have agreed to Quvex's safety terms and the disclosed agency fee.`;
