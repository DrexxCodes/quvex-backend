export const LODGE_STATUSES = ['draft', 'pending_review', 'active', 'rejected', 'paused', 'rented', 'expired', 'archived'] as const;
export type LodgeStatus = (typeof LODGE_STATUSES)[number];

/** Statuses where the lodge is (or is about to be) in front of students. Edits to these must stay publishable. */
export const LIVE_LODGE_STATUSES: readonly LodgeStatus[] = ['pending_review', 'active', 'paused', 'rented', 'expired'];

export const LODGE_ACTIONS = ['publish', 'pause', 'mark_rented', 'relist', 'renew', 'archive', 'restore'] as const;
export type LodgeAction = (typeof LODGE_ACTIONS)[number];

export const ROOM_TYPES = ['single_room', 'self_contain', 'shared_room', 'two_bedroom', 'three_bedroom', 'flat', 'other'] as const;
export type RoomType = (typeof ROOM_TYPES)[number];

export const LODGE_SORTS = ['new', 'price_asc', 'price_desc'] as const;
export type LodgeSort = (typeof LODGE_SORTS)[number];

/** Limits shared by the schema, the readiness rules and the docs. */
export const LODGE_LIMITS = {
  images: 8,
  amenities: 20,
  minPhotos: 3,
  minDescription: 30,
  /** Same ceiling as the SQL checks (NGN 1 billion). */
  maxKobo: 100_000_000_000,
  /** Paystack takes nothing under NGN 100. */
  minTotalKobo: 10_000,
} as const;

export interface LodgeMedia {
  id: string;
  kind: 'image' | 'video';
  url: string;
  sortOrder: number;
}

export interface LodgeInput {
  title: string;
  description: string;
  roomType: RoomType | null;
  annualRentKobo: number;
  cautionFeeKobo: number;
  agencyFeeKobo: number;
  state: string | null;
  institution: string | null;
  campus: string | null;
  zone: string | null;
  address: string | null;
  amenities: string[];
  media: Array<{ kind: 'image' | 'video'; url: string }>;
  /** A zone from the managed locations. When set, state, institution, campus and zone are copied from it. */
  zoneId: string | null;
}

export interface LodgeIssue {
  field: 'title' | 'description' | 'rent' | 'total' | 'location' | 'media';
  message: string;
}

export interface SellerLodge {
  id: string;
  slug: string;
  title: string;
  description: string;
  status: LodgeStatus;
  roomType: RoomType | null;
  annualRentKobo: number;
  cautionFeeKobo: number;
  agencyFeeKobo: number;
  totalKobo: number;
  state: string | null;
  institution: string | null;
  campus: string | null;
  zone: string | null;
  address: string | null;
  amenities: string[];
  coverUrl: string | null;
  zoneId: string | null;
  media: LodgeMedia[];
  rejectionReason: string | null;
  submittedAt: string | null;
  publishedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** What is missing before this can go live. Empty means ready. */
  publishIssues: LodgeIssue[];
  /** The escrow that holds or has released money for this lodge, if any (blocks relisting). */
  escrow: { id: string; status: string } | null;
}

export type SellerLodgeListItem = Pick<
  SellerLodge,
  'id' | 'slug' | 'title' | 'status' | 'coverUrl' | 'totalKobo' | 'annualRentKobo' | 'campus' | 'zone' | 'state' | 'roomType' | 'expiresAt' | 'updatedAt' | 'rejectionReason'
>;

export interface SellerLodgePage {
  items: SellerLodgeListItem[];
  nextCursor: string | null;
  counts: Record<string, number>;
}

export interface AgentBrief {
  username: string;
  storeName: string;
  logoUrl: string | null;
  kind: 'merchant' | 'lodge_agent' | 'student';
  badge: 'student' | 'merchant' | 'lodge_agent' | 'alumni' | null;
  joinedAt: string;
}

export interface LodgeCard {
  id: string;
  slug: string;
  title: string;
  coverUrl: string | null;
  totalKobo: number;
  annualRentKobo: number;
  roomType: RoomType | null;
  state: string | null;
  campus: string | null;
  zone: string | null;
  publishedAt: string | null;
  agent: Pick<AgentBrief, 'username' | 'storeName' | 'logoUrl' | 'kind' | 'badge'>;
}

export interface LodgePage {
  items: LodgeCard[];
  nextCursor: string | null;
}

export type Availability = 'available' | 'reserved' | 'rented' | 'expired';

export interface LodgeDetail extends LodgeCard {
  description: string;
  institution: string | null;
  address: string | null;
  cautionFeeKobo: number;
  agencyFeeKobo: number;
  amenities: string[];
  media: LodgeMedia[];
  expiresAt: string | null;
  availability: Availability;
  /** What the student pays, worked out by the server from the live fee rules. */
  quote: { subtotalKobo: number; serviceFeeKobo: number; totalKobo: number };
  autoReleaseDays: number;
  agentInfo: AgentBrief;
}

export interface BrowseQuery {
  q?: string | undefined;
  state?: string | undefined;
  campus?: string | undefined;
  zone?: string | undefined;
  zoneId?: string | undefined;
  campusId?: string | undefined;
  roomType?: RoomType | undefined;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  sort: LodgeSort;
  limit: number;
  cursor?: string | undefined;
}
