export interface TeamMember {
  userId: string;
  email: string;
  fullName: string | null;
  isSuper: boolean;
  active: boolean;
  /** Super admins list every scope. */
  scopes: string[];
  addedByEmail: string | null;
  createdAt: string;
}
