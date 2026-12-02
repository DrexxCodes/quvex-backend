import 'fastify';
import type { AuthContext } from '../modules/auth/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth plugin when a valid Supabase access token is sent. Null for guests. */
    auth: AuthContext | null;
  }
}
