export type BusinessStatus = 'pending' | 'active' | 'suspended' | 'banned';
export type TargetType = 'roommate_post' | 'lodge' | 'product' | 'seller';
export interface Admin {
  id: string;
  email: string | null;
}
