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
export interface RefundInput {
  /** The reference of the payment being refunded. */
  transactionReference: string;
  amountKobo: number;
  merchantNote?: string;
  customerNote?: string;
}
export interface CreatedRefund {
  /** Paystack's id for the refund. */
  id: string;
  /** pending, processing, processed, failed, needs-attention */
  status: string;
}
export interface VerifiedTransaction {
  /** Paystack's own status: success, failed, abandoned, pending, ongoing, queued, reversed. */
  status: string;
  reference: string;
  amountKobo: number;
  currency: string;
  gatewayResponse: string | null;
}

export interface Bank {
  name: string;
  code: string;
}
export interface TransferInput {
  amountKobo: number;
  recipientCode: string;
  /** Ours, 16 to 50 characters of a-z 0-9 _ -. Paystack refuses a reference it has seen, which makes a retried call safe. */
  reference: string;
  reason?: string;
}
export interface TransferResult {
  /** success, pending, otp, failed, reversed ... as Paystack says it. */
  status: string;
  transferCode: string | null;
  reference: string;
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
 * it is never read from env and never logged. Stage 4: check a key, initialize, verify. Stage 5: refund.
 * Stage 6: bank list, resolve account, transfer recipient, transfer, verify transfer and balance.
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

    /** Asks Paystack to return money from a paid transaction (full or partial). The result arrives later as the refund.processed webhook. */
    async refund(input: RefundInput): Promise<CreatedRefund> {
      const { http, json } = await call<{ id?: number | string; status?: string }>('POST', '/refund', {
        transaction: input.transactionReference,
        amount: input.amountKobo,
        currency: 'NGN',
        ...(input.merchantNote ? { merchant_note: input.merchantNote } : {}),
        ...(input.customerNote ? { customer_note: input.customerNote } : {}),
      });
      if (!(http === 200 || http === 201) || !json?.status || !json.data) throw new PaystackError(http, json?.message || 'Paystack could not start the refund');
      return { id: String(json.data.id ?? ''), status: json.data.status ?? 'pending' };
    },

    /** Every Nigerian bank Paystack can pay. Follows Paystack's cursor, so the list is complete. */
    async listBanks(): Promise<Bank[]> {
      const banks: Bank[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const qs = new URLSearchParams({ country: 'nigeria', currency: 'NGN', perPage: '100', use_cursor: 'true', ...(cursor ? { next: cursor } : {}) });
        const res: { http: number; json: (Envelope<Array<{ name: string; code: string; active?: boolean }>> & { meta?: { next?: string | null } }) | null } = await call<Array<{ name: string; code: string; active?: boolean }>>('GET', `/bank?${qs}`);
        if (res.http !== 200 || !res.json?.status || !Array.isArray(res.json.data)) throw new PaystackError(res.http, res.json?.message || 'Paystack could not list banks');
        for (const b of res.json.data) if (b.active !== false && b.code && b.name) banks.push({ name: b.name, code: String(b.code) });
        cursor = res.json.meta?.next ?? null;
        if (!cursor) break;
      }
      return banks;
    },

    /** The name on a bank account. Paystack answers 422 for an account it cannot resolve. */
    async resolveAccount(accountNumber: string, bankCode: string): Promise<{ accountName: string; accountNumber: string }> {
      const qs = new URLSearchParams({ account_number: accountNumber, bank_code: bankCode });
      const { http, json } = await call<{ account_name: string; account_number: string }>('GET', `/bank/resolve?${qs}`);
      if (http !== 200 || !json?.status || !json.data?.account_name) throw new PaystackError(http, json?.message || 'Could not resolve this account');
      return { accountName: json.data.account_name, accountNumber: json.data.account_number };
    },

    /** Creates (or returns, Paystack dedupes) the payee for a bank account. */
    async createRecipient(input: { name: string; accountNumber: string; bankCode: string }): Promise<string> {
      const { http, json } = await call<{ recipient_code: string }>('POST', '/transferrecipient', {
        type: 'nuban', name: input.name, account_number: input.accountNumber, bank_code: input.bankCode, currency: 'NGN',
      });
      if (!(http === 200 || http === 201) || !json?.status || !json.data?.recipient_code) throw new PaystackError(http, json?.message || 'Paystack could not save the payee');
      return json.data.recipient_code;
    },

    /** Starts a payout from the platform's Paystack balance. The final result arrives as transfer.success, transfer.failed or transfer.reversed. */
    async transfer(input: TransferInput): Promise<TransferResult> {
      const { http, json } = await call<{ status?: string; transfer_code?: string; reference?: string }>('POST', '/transfer', {
        source: 'balance', amount: input.amountKobo, recipient: input.recipientCode, reference: input.reference, currency: 'NGN',
        ...(input.reason ? { reason: input.reason } : {}),
      });
      if (!(http === 200 || http === 201) || !json?.status || !json.data) throw new PaystackError(http, json?.message || 'Paystack could not start the transfer');
      return { status: json.data.status ?? 'pending', transferCode: json.data.transfer_code ?? null, reference: json.data.reference ?? input.reference };
    },

    /** Where a transfer stands, by our reference. 404 means Paystack never received it. */
    async verifyTransfer(reference: string): Promise<{ status: string; transferCode: string | null }> {
      const { http, json } = await call<{ status?: string; transfer_code?: string }>('GET', `/transfer/verify/${encodeURIComponent(reference)}`);
      if (http !== 200 || !json?.status || !json.data) throw new PaystackError(http, json?.message || 'Paystack could not verify the transfer');
      return { status: json.data.status ?? 'pending', transferCode: json.data.transfer_code ?? null };
    },

    /** The NGN balance Paystack holds for us, in kobo. */
    async balance(): Promise<number> {
      const { http, json } = await call<Array<{ currency: string; balance: number }>>('GET', '/balance');
      if (http !== 200 || !json?.status || !Array.isArray(json.data)) throw new PaystackError(http, json?.message || 'Paystack could not read the balance');
      return json.data.find((b) => b.currency === 'NGN')?.balance ?? 0;
    },
  };
}

export type PaystackClient = ReturnType<typeof paystack>;

/** Paystack failures reach the caller as a 502 with Paystack's own message. */
export const paystackFailure = (err: unknown) =>
  new AppError(502, 'PAYSTACK_ERROR', err instanceof PaystackError ? err.message : 'Could not reach Paystack. Try again in a moment.');
