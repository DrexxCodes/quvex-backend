import rawBody from 'fastify-raw-body';
import fp from 'fastify-plugin';

/**
 * Exposes `request.rawBody` ONLY on routes that opt in with `config: { rawBody: true }`.
 * The Paystack webhook needs the untouched bytes for the HMAC SHA512 signature check.
 */
export default fp(async (app) => {
  await app.register(rawBody, {
    field: 'rawBody',
    global: false,
    encoding: false,
    runFirst: true,
  });
}, { name: 'raw-body' });
