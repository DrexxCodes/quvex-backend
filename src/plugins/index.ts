import type { FastifyInstance } from 'fastify';
import auth from './auth.js';
import type { AuthResolver } from './auth.js';
import rateLimit from './rate-limit.js';
import rawBody from './raw-body.js';
import rbac from './rbac.js';
import scopes from './scopes.js';

export interface PluginOptions {
  /** Tests inject a fake resolver so no Supabase or database is needed. */
  authResolver?: AuthResolver;
}

export async function registerPlugins(app: FastifyInstance, opts: PluginOptions = {}) {
  await app.register(rateLimit);
  await app.register(rawBody);
  await app.register(auth, { resolver: opts.authResolver });
  await app.register(rbac);
  await app.register(scopes);
}
