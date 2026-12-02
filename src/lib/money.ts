/** All money is integer kobo. Never use floats for amounts. */
export type Kobo = number;

export const nairaToKobo = (naira: number): Kobo => Math.round(naira * 100);
export const koboToNaira = (kobo: Kobo): number => kobo / 100;

/** pct is a plain percentage, e.g. 5 means 5%. Rounds half up to the kobo, in integer maths. */
export function percentOf(kobo: Kobo, pct: number): Kobo {
  if (!Number.isInteger(kobo)) throw new RangeError('kobo must be an integer');
  // work in basis points to avoid float drift
  const bps = Math.round(pct * 100);
  return Math.floor((kobo * bps + 5000) / 10000);
}
