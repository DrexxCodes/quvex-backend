import type { FastifyInstance } from 'fastify';
import auth from './auth.js';
import rateLimit from './rate-limit.js';
import rawBody from './raw-body.js';
import rbac from './rbac.js';

export async function registerPlugins(app: FastifyInstance) {
  await app.register(rateLimit);
  await app.register(rawBody);
  await app.register(auth);
  await app.register(rbac);
}
