import { z } from 'zod';

export { errorResponse } from '../settings/schema.js';

const scopeName = z.string().trim().min(3).max(60);

export const catalogItem = z.object({ scope: z.string(), group: z.string(), label: z.string(), description: z.string(), requires: z.string().nullable() });

export const iamMeResponse = z.object({
  userId: z.string(),
  email: z.string(),
  isSuper: z.boolean(),
  active: z.boolean(),
  scopes: z.array(z.string()),
  catalog: z.array(catalogItem),
});

export const memberView = z.object({
  userId: z.uuid(),
  email: z.string(),
  fullName: z.string().nullable(),
  isSuper: z.boolean(),
  active: z.boolean(),
  scopes: z.array(z.string()),
  addedByEmail: z.string().nullable(),
  createdAt: z.string(),
});
export const teamListResponse = z.object({ items: z.array(memberView) });
export const teamMemberResponse = z.object({ member: memberView });
export const teamRemoveResponse = z.object({ ok: z.literal(true) });

export const userIdParams = z.object({ userId: z.uuid() });

export const addMemberBody = z
  .object({ email: z.string().trim().toLowerCase().pipe(z.email()), scopes: z.array(scopeName).max(100).default([]) })
  .strict();

/** Send `scopes` to replace the whole set, or `grant` / `revoke` to change some. `active` switches the admin on or off. */
export const patchMemberBody = z
  .object({
    scopes: z.array(scopeName).max(100).optional(),
    grant: z.array(scopeName).max(100).optional(),
    revoke: z.array(scopeName).max(100).optional(),
    active: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change')
  .refine((b) => !(b.scopes && (b.grant || b.revoke)), 'Send either scopes, or grant and revoke');
