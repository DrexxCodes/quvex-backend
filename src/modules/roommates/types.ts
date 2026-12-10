export const ROOMMATE_STATUSES = ['pending_review', 'active', 'rejected', 'filled', 'expired', 'removed'] as const;
export type RoommateStatus = (typeof ROOMMATE_STATUSES)[number];
export type Gender = 'male' | 'female';
export type PreferredGender = Gender | 'any';
export type RoommateAction = 'renew' | 'fill' | 'remove';

export const ROOMMATE_LIMITS = { photos: 5, notes: 1500 } as const;

export interface RoommateInput {
  zoneId: string;
  apartmentArea: string;
  moveInDate: string;
  houseNotes: string;
  ownGender: Gender;
  preferredGender: PreferredGender;
  rentSplitKobo: number;
  contactPhone: string;
  whatsapp: string | null;
  photos: string[];
}

export interface PostAuthor {
  name: string;
  badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null;
  /** A hash of the user id, for the DiceBear avatar. Never the email. */
  avatarSeed: string;
}

export interface RoommateCard {
  id: string;
  ref: string;
  coverUrl: string | null;
  zone: string;
  campus: string;
  apartmentArea: string;
  moveInDate: string;
  rentSplitKobo: number;
  ownGender: Gender;
  preferredGender: PreferredGender;
  publishedAt: string | null;
  author: PostAuthor;
}

export interface RoommatePost extends RoommateCard {
  houseNotes: string;
  photos: string[];
  expiresAt: string | null;
  status: RoommateStatus;
  institution: string;
  state: string;
}

/** What the author sees: their own post with everything, including the contact numbers and any rejection reason. */
export interface MyRoommatePost extends RoommatePost {
  zoneId: string;
  contactPhone: string;
  whatsapp: string | null;
  rejectionReason: string | null;
}

export interface BrowseQuery {
  zoneId?: string | undefined;
  campusId?: string | undefined;
  /** The gender of the person who wrote the post. */
  gender?: Gender | undefined;
  /** "I am looking as": only posts by the same gender who would take this gender (the default same-gender matching). */
  lookingAs?: Gender | undefined;
  minBudget?: number | undefined;
  maxBudget?: number | undefined;
  moveInFrom?: string | undefined;
  moveInTo?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

export interface ContactResult {
  phone: string;
  whatsapp: string | null;
  message: string;
}

export interface QueueItem {
  id: string;
  ref: string;
  coverUrl: string | null;
  zone: string;
  campus: string;
  apartmentArea: string;
  rentSplitKobo: number;
  authorName: string;
  createdAt: string;
  reports: number;
}
