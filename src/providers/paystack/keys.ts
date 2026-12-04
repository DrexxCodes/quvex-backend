/** Paystack key formats. Checking the shape first rejects typos and pasted junk before any network call. */
export type PaystackMode = 'test' | 'live';

export const SECRET_KEY_RE = /^sk_(test|live)_[A-Za-z0-9]{16,}$/;
export const PUBLIC_KEY_RE = /^pk_(test|live)_[A-Za-z0-9]{16,}$/;

/** test or live, read from the key prefix. Null when the text is not a Paystack key. Works on masked hints too. */
export function modeOfKey(key: string | null | undefined): PaystackMode | null {
  const m = /^(?:sk|pk)_(test|live)_/.exec(key ?? '');
  return m ? (m[1] as PaystackMode) : null;
}
