import { z } from 'zod';
import { errorResponse } from '../settings/schema.js';
import { REFERRAL_CODE_RE } from './rules.js';

export { errorResponse };

const code = z.string().trim().toLowerCase().regex(REFERRAL_CODE_RE, 'A referral code looks like qvx-a93c4d');

const dayCount = z.object({ day: z.string(), signups: z.number().int() });

export const myReferralsResponse = z.object({ code: z.string().nullable(), total: z.number().int(), last7: z.array(dayCount) });
export const generateResponse = z.object({ code: z.string(), created: z.boolean() });

export const checkQuery = z.object({ code: z.string().trim().toLowerCase().max(20) });
export const checkResponse = z.object({ valid: z.boolean() });

export const claimBody = z.object({ code }).strict();
export const claimResponse = z.object({ status: z.enum(['ok', 'invalid', 'self', 'already', 'too_late']) });

export const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(400).optional() });
export const idParams = z.object({ id: z.uuid() });

const owner = z.object({ id: z.uuid(), fullName: z.string().nullable(), email: z.string() });
export const codeView = z.object({ id: z.uuid(), code: z.string(), uses: z.number().int(), createdAt: z.string(), owner });
export const codeListResponse = z.object({ items: z.array(codeView), nextCursor: z.string().nullable() });
export const codeDetailResponse = codeView.extend({ allTime: z.number().int(), last7: z.array(dayCount) });

export const signupView = z.object({ id: z.uuid(), fullName: z.string().nullable(), email: z.string(), status: z.enum(['counted', 'pending']), joinedAt: z.string() });
export const signupListResponse = z.object({ items: z.array(signupView), nextCursor: z.string().nullable() });
