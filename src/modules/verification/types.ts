export type VerificationKind = 'student' | 'merchant' | 'lodge_agent';
export type BadgeKind = VerificationKind | 'alumni';
export type VerificationStatus = 'pending' | 'approved' | 'rejected';
export type IdType = 'student_id' | 'smart_card' | 'fees_receipt' | 'nin' | 'drivers_license' | 'voters_card' | 'passport';

/** Which ID documents count for which badge (PRD 5.16). */
export const ID_TYPES_BY_KIND: Record<VerificationKind, readonly IdType[]> = {
  student: ['student_id', 'smart_card', 'fees_receipt'],
  merchant: ['nin', 'drivers_license', 'voters_card', 'passport'],
  lodge_agent: ['nin', 'drivers_license', 'voters_card', 'passport'],
};

export interface VerificationSummary {
  id: string;
  kind: VerificationKind;
  status: VerificationStatus;
  idType: IdType;
  rejectionReason: string | null;
  createdAt: string;
  decidedAt: string | null;
  purgeAt: string | null;
  docsDeleted: boolean;
}

export interface MyVerification {
  badge: BadgeKind | null;
  badgeAt: string | null;
  locationId: string | null;
  business: { kind: VerificationKind; status: 'pending' | 'active' | 'suspended' | 'banned'; badge: BadgeKind | null } | null;
  /** The one badge this person can apply for: their store's kind, or Verified Student for everyone else. */
  eligibleKind: VerificationKind;
  requireKyc: boolean;
  purgeDays: number;
  latest: VerificationSummary | null;
  canApply: boolean;
  canDeleteDocs: boolean;
  canUpgradeAlumni: boolean;
}

export interface SubmitInput {
  kind: VerificationKind;
  idType: IdType;
  idPath: string;
  selfiePath: string;
  extraPath: string | null;
  details: string | null;
}

export interface QueueItem {
  id: string;
  kind: VerificationKind;
  status: VerificationStatus;
  name: string;
  email: string;
  storeName: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface ReviewDetail extends QueueItem {
  idType: IdType;
  details: string | null;
  consentAt: string;
  rejectionReason: string | null;
  docsDeleted: boolean;
  purgeAt: string | null;
  phone: string | null;
  business: { storeName: string; username: string; kind: VerificationKind; status: string } | null;
  earlier: number;
  /** Signed links that stop working in about five minutes. Null when the photos were deleted. */
  idUrl: string | null;
  selfieUrl: string | null;
  extraUrl: string | null;
}
