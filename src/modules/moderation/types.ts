export type BusinessStatus = 'pending' | 'active' | 'suspended' | 'banned';
export type TargetType = 'roommate_post' | 'lodge' | 'product' | 'seller' | 'chat_user' | 'chat_room';
export interface Admin {
  id: string;
  email: string | null;
}
