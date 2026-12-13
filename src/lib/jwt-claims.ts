/**
 * Reads the Supabase session id (`session_id`) out of an access token.
 * Only call this on a token that was already verified: it decodes the payload, it does not check the signature.
 */
export function sessionIdOf(token: string): string | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { session_id?: unknown };
    return typeof claims.session_id === 'string' && /^[0-9a-f-]{36}$/i.test(claims.session_id) ? claims.session_id : null;
  } catch {
    return null;
  }
}
