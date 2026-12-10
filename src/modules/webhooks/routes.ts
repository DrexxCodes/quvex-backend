import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { unauthorized } from '../../lib/errors.js';
import { paystackConfigService } from '../payments/paystack.service.js';
import { webhooksRepository } from './repository.js';
import { eventIdOf, verifySignature } from './signature.js';
import { webhooksService } from './service.js';

const envelope = z.object({ event: z.string().min(3).max(80), data: z.record(z.string(), z.unknown()).default({}) });

export default async function webhooksRoutes(app: FastifyInstance) {
  app.post('/webhooks/paystack', {
    // Paystack's servers call this, in bursts. The signature is the real gate.
    config: { rawBody: true, rateLimit: { max: 600, timeWindow: '1 minute' } },
    schema: { tags: ['webhooks'], summary: 'Paystack events (charge.success, refund.processed, refund.failed). Signature checked, stored first, then processed. Always 200 once stored' },
    handler: async (req, reply) => {
      const raw = (req as unknown as { rawBody?: Buffer | string }).rawBody;
      const key = await paystackConfigService.getWebhookSigningKey();
      if (!raw || !key || !verifySignature(raw, req.headers['x-paystack-signature'] as string | undefined, key)) throw unauthorized('Invalid signature');

      const parsed = envelope.safeParse(req.body);
      if (!parsed.success) return reply.code(200).send({ received: true, ignored: true });
      const { event, data } = parsed.data;
      const reference = typeof data.reference === 'string' ? data.reference : typeof data.transaction_reference === 'string' ? data.transaction_reference : null;

      const id = await webhooksRepository.store(eventIdOf(raw), event, reference, parsed.data);
      if (!id) return reply.code(200).send({ received: true, duplicate: true });
      await webhooksService.process(id);
      return reply.code(200).send({ received: true });
    },
  });
}
