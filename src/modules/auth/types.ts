export type Role = 'user' | 'seller' | 'admin';
export type BusinessStatus = 'pending' | 'active' | 'suspended' | 'banned';
export type BusinessKind = 'merchant' | 'lodge_agent' | 'student';

/** What every authenticated request carries. Loaded fresh from the database on each request, so a ban or role change applies immediately. */
export interface AuthContext {
  userId: string;
  email: string;
  role: Role;
  business: { id: string; status: BusinessStatus } | null;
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
