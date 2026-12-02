import fp from 'fastify-plugin';

/**
 * Stage 0 placeholder. Stage 1 verifies the Supabase JWT here and fills `request.auth`
 * (user id + role from `profiles.role`). Until then every request is anonymous.
 */
export default fp(async (app) => {
  app.decorateRequest('auth', null);
}, { name: 'auth' });
