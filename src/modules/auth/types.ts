export type Role = 'user' | 'seller' | 'admin';
export type BusinessStatus = 'pending' | 'active' | 'suspended' | 'banned';
export type BusinessKind = 'merchant' | 'lodge_agent' | 'student';

/** What an admin may do. Super admins (made by the make-admin script) hold every scope; `scopes` is already expanded for them. */
export interface AdminAccess {
  isSuper: boolean;
  /** false = switched off by a teammate with access to Teams: the account stays, the admin area is locked. */
  active: boolean;
  scopes: string[];
}

/** What every authenticated request carries. Loaded fresh from the database on each request, so a ban or role change applies immediately. */
export interface AuthContext {
  userId: string;
  email: string;
  role: Role;
  business: { id: string; status: BusinessStatus } | null;
  /** Only set for admins. A missing value on an admin means no access. */
  admin?: AdminAccess | null;
  /** The Supabase session (`session_id` claim) this request's token belongs to. Null for tokens that carry no session, e.g. issued before sessions were tracked. */
  sessionId?: string | null;
}

export interface Profile {
  id: string;
  email: string;
  fullName: string | null;
  phone: string | null;
  role: Role;
}

export interface Business {
  id: string;
  ownerId: string;
  storeName: string;
  username: string;
  kind: BusinessKind;
  status: BusinessStatus;
  statusReason: string | null;
  suspendedUntil: string | null;
  blockPublishing: boolean;
  logoUrl: string | null;
  bannerUrl: string | null;
  bio: string | null;
  contactPhone: string;
  contactEmail: string | null;
  whatsapp: string | null;
  pickupAddress: string | null;
  createdAt: string;
}

export interface OnboardInput {
  storeName: string;
  username: string;
  kind: BusinessKind;
  bio?: string | undefined;
  contactPhone: string;
  contactEmail?: string | undefined;
  whatsapp?: string | undefined;
  logoUrl?: string | undefined;
}
