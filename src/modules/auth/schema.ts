import { z } from 'zod';

export const USERNAME_RE = /^[a-z0-9_]{3,30}$/;
/** Names that would impersonate the platform or collide with routes. */
export const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'quvex', 'support', 'help', 'official', 'staff', 'system', 'root', 'api', 'www',
  'seller', 'sellers', 'store', 'shop', 'lodge', 'lodges', 'login', 'signup', 'account', 'null', 'undefined',
]);

const phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9\s-]{7,16}$/, 'Enter a valid phone number');

export const roleSchema = z.enum(['user', 'seller', 'admin']);
export const businessStatusSchema = z.enum(['pending', 'active', 'suspended', 'banned']);
export const businessKindSchema = z.enum(['merchant', 'lodge_agent', 'student']);

export const profileSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  fullName: z.string().nullable(),
  phone: z.string().nullable(),
  role: roleSchema,
});

export const businessSchema = z.object({
  id: z.uuid(),
  ownerId: z.uuid(),
  storeName: z.string(),
  username: z.string(),
  kind: businessKindSchema,
  status: businessStatusSchema,
  statusReason: z.string().nullable(),
  suspendedUntil: z.string().nullable(),
  blockPublishing: z.boolean(),
  logoUrl: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  bio: z.string().nullable(),
  contactPhone: z.string(),
  contactEmail: z.string().nullable(),
  whatsapp: z.string().nullable(),
  pickupAddress: z.string().nullable(),
  createdAt: z.string(),
});

export const meResponse = z.object({ user: profileSchema, business: businessSchema.nullable() });

export const updateMeBody = z
  .object({
    fullName: z.string().trim().min(2).max(80).optional(),
    phone: phone.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const usernameQuery = z.object({ username: z.string().trim().toLowerCase().min(1).max(40) });
export const usernameResponse = z.object({ available: z.boolean(), reason: z.string().nullable() });

export const onboardBody = z.object({
  storeName: z.string().trim().min(2).max(60),
  username: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => v.replace(/^@/, ''))
    .pipe(z.string().regex(USERNAME_RE, 'Use 3 to 30 letters, numbers or underscores')),
  kind: businessKindSchema.default('merchant'),
  bio: z.string().trim().max(500).optional(),
  contactPhone: phone,
  contactEmail: z.email().optional(),
  whatsapp: phone.optional(),
  logoUrl: z.url().optional(),
});

/** Store look: logo and cover. `null` clears it (the app then shows the generated logo or the default cover). */
export const updateStoreBody = z
  .object({
    logoUrl: z.url().max(500).nullable().optional(),
    bannerUrl: z.url().max(500).nullable().optional(),
    /** Where buyers collect pickup orders. `null` switches pickup off for the store. */
    pickupAddress: z.string().trim().min(5, 'Enter the full address').max(200).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});
