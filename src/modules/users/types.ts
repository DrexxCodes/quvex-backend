import type { DeviceView } from '../notifications/devices.js';

export interface UserProfile {
  id: string;
  email: string;
  fullName: string | null;
  phone: string | null;
  role: 'user' | 'seller' | 'admin';
  badge: string | null;
  location: string | null;
  joinedAt: string;
  emailConfirmedAt: string | null;
  lastSignInAt: string | null;
  signInMethods: string[];
  /** Orders this person placed as a buyer. */
  ordersPlaced: number;
  disabledAt: string | null;
  disabledReason: string | null;
  /** Admins only. */
  admin: { isSuper: boolean; active: boolean; scopes: number } | null;
}

export interface UserReferral {
  code: string | null;
  codeUses: number;
  allTime: number;
  referredBy: { email: string; counted: boolean } | null;
}

export interface UserStore {
  id: string;
  storeName: string;
  username: string;
  kind: string;
  status: string;
  statusReason: string | null;
  suspendedUntil: string | null;
  contactPhone: string;
  createdAt: string;
  products: number;
  ordersReceived: number;
  withdrawals: number;
  paidOutKobo: number;
}

export interface WithdrawalRow {
  id: string;
  saleDay: string;
  amountKobo: number;
  feeKobo: number;
  payoutKobo: number;
  status: string;
  bankName: string;
  /** Last four digits only. */
  accountLast4: string;
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface WithdrawalPage {
  items: WithdrawalRow[];
  nextCursor: string | null;
}

export interface UserDetail {
  profile: UserProfile;
  referral: UserReferral;
  store: UserStore | null;
  withdrawals: WithdrawalPage;
  /** null = Firebase is not set up on the server. */
  devices: DeviceView[] | null;
}
