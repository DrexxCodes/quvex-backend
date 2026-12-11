import { AppError, notFound } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { referralsRepository as repo } from './repository.js';
import { REFERRAL_CODE_RE, generateReferralCode, normalizeCode } from './rules.js';

const strip = <T extends { cursorText: string }>(r: T): Omit<T, 'cursorText'> => {
  const { cursorText: _c, ...rest } = r;
  return rest;
};

export const referralsService = {
  mine: (userId: string) => repo.mine(userId),

  async generate(userId: string) {
    const result = await repo.ensureCode(userId, generateReferralCode);
    if (!result) throw new AppError(503, 'CODE_BUSY', 'Could not create a code right now. Try again in a moment.');
    return result;
  },

  /** Does a code exist? Public (the signup page ticks it); says nothing about who owns it. */
  async check(raw: string) {
    const code = normalizeCode(raw);
    return { valid: REFERRAL_CODE_RE.test(code) && (await repo.codeExists(code)) };
  },

  /** For sign-ins that cannot carry the code in their metadata (Google). The database decides whether the account qualifies. */
  async claim(userId: string, code: string) {
    return { status: await repo.claim(userId, normalizeCode(code)) };
  },

  async adminList(q: { limit: number; cursor?: string | undefined }) {
    const { rows, hasMore } = await repo.adminCodes(q.limit, q.cursor ? decodeKeyset(q.cursor) : null);
    const last = rows.at(-1);
    return { items: rows.map(strip), nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorText, id: last.id }) : null };
  },

  async adminDetail(id: string) {
    const detail = await repo.adminCode(id);
    if (!detail) throw notFound('Referral code not found');
    return detail;
  },

  async adminSignups(id: string, q: { limit: number; cursor?: string | undefined }) {
    if (!(await repo.adminCode(id))) throw notFound('Referral code not found');
    const { rows, hasMore } = await repo.adminSignups(id, q.limit, q.cursor ? decodeKeyset(q.cursor) : null);
    const last = rows.at(-1);
    return { items: rows.map(strip), nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorText, id: last.id }) : null };
  },
};
