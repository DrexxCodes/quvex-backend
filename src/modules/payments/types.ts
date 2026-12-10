import type { PaystackMode } from '../../providers/paystack/keys.js';

export const SECRET_NAMES = ['paystack_public_key', 'paystack_secret_key', 'paystack_webhook_secret'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export type PaymentStatus = 'pending' | 'paid' | 'failed';

export interface Payment {
  id: string;
  reference: string;
  purpose: 'upload_fee' | 'order' | 'lodge';
  status: PaymentStatus;
  amountKobo: number;
  email: string;
  businessId: string | null;
  productId: string | null;
  authorizationUrl: string | null;
}

export interface SecretStatus {
  set: boolean;
  /** Masked, safe to show: `sk_live_••••••••3f9a`. The real value never leaves the backend. */
  hint: string | null;
  updatedAt: string | null;
}

export interface PaystackStatus {
  configured: boolean;
  mode: PaystackMode | null;
  publicKey: SecretStatus;
  secretKey: SecretStatus;
  webhookSecret: SecretStatus;
}

export type TestResult = 'valid' | 'invalid' | 'unreachable' | 'not_configured';

export interface KeyTestReport {
  result: TestResult;
  mode: PaystackMode | null;
  message: string;
  /** Null when there was no public key to compare. */
  publicKeyMatches: boolean | null;
  checkedAt: string;
}
