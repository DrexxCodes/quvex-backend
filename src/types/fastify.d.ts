import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth plugin in Stage 1. */
    auth?: { userId: string; role: 'user' | 'seller' | 'admin' } | null;
  }
}
