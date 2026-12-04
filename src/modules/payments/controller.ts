import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { forbidden, unauthorized } from '../../lib/errors.js';
import { paystackConfigService } from './paystack.service.js';
import type { saveKeysBody, testKeysBody, verifyBody } from './schema.js';
import { uploadPaymentService } from './upload.service.js';
import type { UploadCaller } from './upload.service.js';

const actor = (req: FastifyRequest) => {
  if (!req.auth) throw unauthorized();
  return { id: req.auth.userId, email: req.auth.email };
};

/** requireSeller guarantees a business, this only narrows the type. */
function seller(req: FastifyRequest): UploadCaller {
  if (!req.auth) throw unauthorized();
  if (!req.auth.business) throw forbidden('A business profile is required');
  return { userId: req.auth.userId, businessId: req.auth.business.id, email: req.auth.email };
}

type Id = { Params: { id: string } };

export const paymentsController = {
  status: async () => paystackConfigService.status(),
  test: async (req: FastifyRequest<{ Body: z.infer<typeof testKeysBody> }>) => paystackConfigService.test(req.body),
  saveKeys: async (req: FastifyRequest<{ Body: z.infer<typeof saveKeysBody> }>) => paystackConfigService.save(req.body, actor(req)),

  startUpload: async (req: FastifyRequest<Id>) => uploadPaymentService.start(seller(req), req.params.id),
  verifyUpload: async (req: FastifyRequest<Id & { Body: z.infer<typeof verifyBody> }>) => uploadPaymentService.verify(seller(req), req.params.id, req.body.reference),
};
