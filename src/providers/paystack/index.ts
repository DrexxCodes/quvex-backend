import { AppError } from '../../lib/errors.js';

const BASE_URL = 'https://api.paystack.co';

export type KeyCheck = { result: 'valid' } | { result: 'invalid'; message: string } | { result: 'unreachable'; message: string };

export interface InitializeInput {
  email: string;
  amountKobo: number;
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
}
export interface InitializedTransaction {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}
export interface VerifiedTransaction {
  /** Paystack's own status: success, failed, abandoned, pending, ongoing, queued, reversed. */
  status: string;
  reference: string;
  amountKobo: number;
  currency: string;
  gatewayResponse: string | null;
}

/** Paystack answered, but not with success. `status` is the HTTP status. */
export class PaystackError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'PaystackError';
  }
}

interface Envelope<T> {
  status: boolean;
  message: string;
  data: T;
}

export interface PaystackOptions {
  secretKey: string;
  /** Tests inject a fake fetch. */
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

/**
 * Thin Paystack client (the PaymentProvider). The key is passed in by the caller, who reads it from `platform_secrets`;
 * it is never read from env and never logged. Stage 4 needs: check a key, initialize, verify.
 * Later stages add refund, transfer recipient, transfer, resolve account, bank list and balance here.
 */
export function paystack({ secretKey, fetch: doFetch = fetch, baseUrl = BASE_URL, timeoutMs = 10_000 }: PaystackOptions) {
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ http: number; json: Envelope<T> | null }> {
    const res = await doFetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secretKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => null)) as Envelope<T> | null;
    return { http: res.status, json };
  }

  return {
    /** Read-only call that needs a working secret key. 401 means the key is wrong, anything else odd means we could not tell. */
    async checkKey(): Promise<KeyCheck> {
      try {
        const { http, json } = await call('GET', '/balance');
        if (http === 200 && json?.status === true) return { result: 'valid' };
        if (http === 401) return { result: 'invalid', message: json?.message || 'Paystack rejected this secret key' };
        return { result: 'unreachable', message: json?.message || `Paystack answered with HTTP ${http}` };
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        return { result: 'unreachable', message: timedOut ? 'Paystack did not answer in time' : 'Could not reach Paystack' };
      }
    },

    async initialize(input: InitializeInput): Promise<InitializedTransaction> {
      const { http, json } = await call<{ authorization_url: string; access_code: string; reference: string }>('POST', '/transaction/initialize', {
        email: input.email,
        amount: input.amountKobo,
        currency: 'NGN',
        reference: input.reference,
        callback_url: input.callbackUrl,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
      if (http !== 200 || !json?.status || !json.data?.authorization_url) throw new PaystackError(http, json?.message || 'Paystack could not start the payment');
      return { authorizationUrl: json.data.authorization_url, accessCode: json.data.access_code, reference: json.data.reference };
    },

    async verify(reference: string): Promise<VerifiedTransaction> {
      const { http, json } = await call<{ status: string; reference: string; amount: number; currency: string; gateway_response?: string }>(
        'GET',
        `/transaction/verify/${encodeURIComponent(reference)}`,
      );
      if (http !== 200 || !json?.status || !json.data) throw new PaystackError(http, json?.message || 'Paystack could not verify the payment');
      const d = json.data;
      return { status: d.status, reference: d.reference, amountKobo: d.amount, currency: d.currency, gatewayResponse: d.gateway_response ?? null };
    },
  };
}

export type PaystackClient = ReturnType<typeof paystack>;

/** Paystack failures reach the caller as a 502 with Paystack's own message. */
export const paystackFailure = (err: unknown) =>
  new AppError(502, 'PAYSTACK_ERROR', err instanceof PaystackError ? err.message : 'Could not reach Paystack. Try again in a moment.');
