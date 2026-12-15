import fp from 'fastify-plugin';
import { authRepository } from '../modules/auth/repository.js';
import type { AuthContext } from '../modules/auth/types.js';
import { sessionIdOf } from '../lib/jwt-claims.js';
import { verifyAccessToken } from '../providers/supabase/index.js';

export interface AuthResolver {
  /** Token in, context out. Null means guest (missing, invalid or expired token). */
  resolve(token: string): Promise<AuthContext | null>;
}

export const supabaseAuthResolver: AuthResolver = {
  async resolve(token) {
    const user = await verifyAccessToken(token);
    if (!user) return null;
    const ctx = await authRepository.loadContext(user.id);
    return ctx ? { ...ctx, sessionId: sessionIdOf(token) } : null;
  },
};

/**
 * Fills `request.auth` from the Bearer token. It never rejects: guests simply have `auth = null`
 * (guests can browse, but checkout needs an account). Routes opt in to protection with `app.requireAuth` / `requireRole`.
 */
export default fp<{ resolver?: AuthResolver }>(
  async (app, opts) => {
    const resolver = opts.resolver ?? supabaseAuthResolver;
    app.decorateRequest('auth', null);

    app.addHook('onRequest', async (req) => {
      const header = req.headers.authorization;
      if (!header?.startsWith('Bearer ')) return;
      const token = header.slice(7).trim();
      if (!token) return;
      try {
        req.auth = await resolver.resolve(token);
      } catch (err) {
        // A broken auth backend must not look like "logged out" silently.
        req.log.error({ err }, 'auth resolve failed');
        throw err;
      }
    });
  },
  { name: 'auth' },
);
