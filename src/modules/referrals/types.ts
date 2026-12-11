export interface DayCount {
  /** Africa/Lagos calendar day, YYYY-MM-DD. */
  day: string;
  signups: number;
}

export interface MyReferrals {
  code: string | null;
  /** All-time referrals counted for me. */
  total: number;
  /** The last 7 Lagos days, oldest first, zero-filled. */
  last7: DayCount[];
}

export interface CodeOwner {
  id: string;
  fullName: string | null;
  email: string;
}

export interface AdminCodeRow {
  id: string;
  code: string;
  uses: number;
  createdAt: string;
  owner: CodeOwner;
}

export interface AdminCodeDetail extends AdminCodeRow {
  /** The owner's all-time total (survives referred accounts being deleted). */
  allTime: number;
  last7: DayCount[];
}

export interface AdminSignupRow {
  id: string;
  fullName: string | null;
  email: string;
  /** counted = email confirmed and in the numbers; pending = signed up with the code, email not confirmed yet. */
  status: 'counted' | 'pending';
  joinedAt: string;
}

export type ClaimStatus = 'ok' | 'invalid' | 'self' | 'already' | 'too_late';
