import { randomInt } from 'node:crypto';
import { addDays, lagosDay } from '../../lib/lagos.js';
import type { DayCount } from './types.js';

export const REFERRAL_CODE_RE = /^qvx-[a-z0-9]{6}$/;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** qvx- plus 6 random lowercase letters or digits, drawn with a CSPRNG (e.g. qvx-a93c4d). */
export function generateReferralCode(): string {
  let tail = '';
  for (let i = 0; i < 6; i++) tail += ALPHABET[randomInt(ALPHABET.length)];
  return `qvx-${tail}`;
}

export const normalizeCode = (raw: string): string => raw.trim().toLowerCase();

/** The last `days` Lagos days ending today, oldest first, with days that have no row filled in as 0. */
export function lastDays(rows: readonly DayCount[], days = 7, today: string = lagosDay()): DayCount[] {
  const byDay = new Map(rows.map((r) => [r.day, r.signups]));
  return Array.from({ length: days }, (_, i) => {
    const day = addDays(today, i - (days - 1));
    return { day, signups: byDay.get(day) ?? 0 };
  });
}
