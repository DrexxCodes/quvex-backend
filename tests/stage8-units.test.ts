import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../src/modules/lodges/cursor.js';
import { availabilityOf, lodgeSlug, publishIssues, publishTarget, startsNewPeriod, TRANSITIONS } from '../src/modules/lodges/rules.js';
import { capabilities, keptFeeKobo, refundAmountError } from '../src/modules/escrow/rules.js';

const ready = { title: 'Nice self-contain', description: 'x'.repeat(40), annualRentKobo: 20_000_000, cautionFeeKobo: 0, agencyFeeKobo: 0, state: 'Anambra', zone: 'Ifite', imageCount: 3 };

describe('lodge readiness', () => {
  it('passes a complete lodge', () => expect(publishIssues(ready)).toEqual([]));
  it('names every missing piece', () => {
    const fields = publishIssues({ ...ready, title: 'ab', description: 'short', annualRentKobo: 0, state: null, imageCount: 2 }).map((i) => i.field);
    expect(fields).toEqual(['title', 'description', 'rent', 'location', 'media']);
  });
  it('needs the total to clear the Paystack minimum', () => expect(publishIssues({ ...ready, annualRentKobo: 5_000 }).map((i) => i.field)).toEqual(['total']));
});

describe('lodge lifecycle rules', () => {
  it('goes to review only on a fresh publish when approvals are on', () => {
    expect(publishTarget('draft', true)).toBe('pending_review');
    expect(publishTarget('rejected', true)).toBe('pending_review');
    expect(publishTarget('paused', true)).toBe('active');
    expect(publishTarget('draft', false)).toBe('active');
  });
  it('keeps the expiry date when resuming a paused lodge that is still ahead', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    expect(startsNewPeriod('paused', new Date('2026-12-10T00:00:00Z'), now)).toBe(false);
    expect(startsNewPeriod('paused', new Date('2026-11-01T00:00:00Z'), now)).toBe(true);
    expect(startsNewPeriod('expired', null, now)).toBe(true);
  });
  it('lets only live, unreserved lodges be bought', () => {
    const future = new Date(Date.now() + 86_400_000);
    expect(availabilityOf({ status: 'active', expiresAt: future }, false)).toBe('available');
    expect(availabilityOf({ status: 'active', expiresAt: future }, true)).toBe('reserved');
    expect(availabilityOf({ status: 'rented', expiresAt: future }, false)).toBe('rented');
    expect(availabilityOf({ status: 'active', expiresAt: new Date(Date.now() - 1) }, false)).toBe('expired');
  });
  it('cannot restore anything but an archived lodge, or renew a draft', () => {
    expect(TRANSITIONS.restore.from).toEqual(['archived']);
    expect(TRANSITIONS.renew.from).not.toContain('draft');
  });
  it('makes clean slugs with a tail', () => {
    expect(lodgeSlug('  Cosy 2-Bedroom @ Ifite!! ', 'a1b2c3')).toBe('cosy-2-bedroom-ifite-a1b2c3');
    expect(lodgeSlug('!!!', 'a1b2c3')).toBe('lodge-a1b2c3');
  });
  it('rejects a cursor made for another sort or tampered with', () => {
    const c = encodeCursor({ s: 'price_asc', v: '123', id: '11111111-1111-4111-8111-111111111111' });
    expect(decodeCursor(c, 'price_asc').v).toBe('123');
    expect(() => decodeCursor(c, 'new')).toThrow();
    expect(() => decodeCursor('nonsense', 'new')).toThrow();
    expect(() => decodeCursor(encodeCursor({ s: 'price_asc', v: '1; drop table x', id: '11111111-1111-4111-8111-111111111111' }), 'price_asc')).toThrow();
  });
});

describe('escrow rules', () => {
  const dispute = (openedByRole: 'buyer' | 'seller') => ({ status: 'open' as const, openedByRole });
  it('lets the student confirm and anyone dispute only while held', () => {
    expect(capabilities('held', 'buyer', null, 'none')).toMatchObject({ confirm: true, openDispute: true, resolve: false });
    expect(capabilities('held', 'seller', null, 'none')).toMatchObject({ confirm: false, openDispute: true });
    expect(capabilities('held', 'admin', null, 'none')).toMatchObject({ confirm: false, openDispute: false });
    expect(capabilities('released', 'buyer', null, 'none')).toMatchObject({ confirm: false, openDispute: false });
  });
  it('freezes confirm during a dispute and lets the right people act', () => {
    expect(capabilities('disputed', 'buyer', dispute('buyer'), 'none')).toMatchObject({ confirm: false, withdrawDispute: true, addNote: true });
    expect(capabilities('disputed', 'seller', dispute('buyer'), 'none')).toMatchObject({ withdrawDispute: false, addNote: true });
    expect(capabilities('disputed', 'admin', dispute('buyer'), 'none')).toMatchObject({ resolve: true, withdrawDispute: false });
  });
  it('offers a retry only for refunds that did not leave', () => {
    expect(capabilities('refunded', 'admin', null, 'failed').retryRefund).toBe(true);
    expect(capabilities('refunded', 'admin', null, 'processing').retryRefund).toBe(false);
    expect(capabilities('refunded', 'buyer', null, 'failed').retryRefund).toBe(false);
  });
  it('checks partial refund amounts', () => {
    expect(refundAmountError(1000, undefined)).toMatch(/Enter/);
    expect(refundAmountError(1000, 0)).toMatch(/more than zero/);
    expect(refundAmountError(1000, 1000)).toMatch(/less than the full/);
    expect(refundAmountError(1000, 999)).toBeNull();
  });
  it('splits the platform fee without ever exceeding it', () => {
    expect(keptFeeKobo(1_150_000, 20_700_000, 23_000_000)).toBe(1_035_000);
    expect(keptFeeKobo(1_150_000, 23_000_000, 23_000_000)).toBe(1_150_000);
    expect(keptFeeKobo(100_000_000_000, 299_999_999_999, 300_000_000_000)).toBeLessThanOrEqual(100_000_000_000);
  });
});
