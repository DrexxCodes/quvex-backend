import { z } from 'zod';
import { errorResponse } from '../cart/schema.js';
import { LOCATION_KINDS } from './types.js';

export { errorResponse };
export const idParams = z.object({ id: z.uuid() });

const node = z.object({ id: z.uuid(), kind: z.enum(LOCATION_KINDS), parentId: z.uuid().nullable(), name: z.string(), sortOrder: z.number().int() });
export const listResponse = z.object({ locations: z.array(node) });
export const adminListResponse = z.object({ locations: z.array(node.extend({ isActive: z.boolean() })) });
export const oneResponse = z.object({ location: node.extend({ isActive: z.boolean() }) });

const name = z.string().trim().min(2).max(80);
export const createBody = z
  .object({ kind: z.enum(LOCATION_KINDS), parentId: z.uuid().nullish().transform((v) => v ?? null), name })
  .strict()
  .refine((v) => (v.kind === 'state' || v.kind === 'hub') === (v.parentId === null), { message: 'States and hubs have no parent; everything else needs one', path: ['parentId'] });
export const updateBody = z
  .object({ name: name.optional(), isActive: z.boolean().optional(), sortOrder: z.number().int().min(0).max(100000).optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
