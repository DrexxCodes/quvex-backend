/** Unit tests for Stage 11: the scope catalogue, the route policy table, and the referral code helpers. No database. */
import { describe, expect, it } from 'vitest';
import { ROUTE_SCOPES, scopeForRoute } from '../src/modules/iam/route-scopes.js';
import { ALL_SCOPES, SCOPES, isScope, normalizeScopes, withoutScopes } from '../src/modules/iam/scopes.js';
import { REFERRAL_CODE_RE, generateReferralCode, lastDays, normalizeCode } from '../src/modules/referrals/rules.js';

describe('scope catalogue', () => {
  it('has unique, well formed names', () => {
    expect(new Set(ALL_SCOPES).size).toBe(ALL_SCOPES.length);
    for (const s of ALL_SCOPES) expect(s).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });
  it('only requires scopes that exist, and never itself', () => {
    for (const s of SCOPES) if (s.requires) expect(isScope(s.requires) && s.requires !== s.scope).toBe(true);
  });
  it('every route scope is in the catalogue and every scope guards something', () => {
    const used = new Set(Object.values(ROUTE_SCOPES));
    for (const s of used) expect(isScope(s), s).toBe(true);
    for (const s of ALL_SCOPES) expect(used.has(s), `${s} guards no route`).toBe(true);
  });
  it('granting an action brings its view along; unknown names are reported', () => {
    expect(normalizeScopes(['approvals.decide', 'nope.nope'])).toEqual({ scopes: ['approvals.decide', 'approvals.view'], unknown: ['nope.nope'] });
  });
  it('revoking a view also revokes what depends on it', () => {
    expect(withoutScopes(['approvals.view', 'approvals.decide', 'audit.view'], ['approvals.view'])).toEqual(['audit.view']);
    expect(withoutScopes(['approvals.view', 'approvals.decide'], ['approvals.decide'])).toEqual(['approvals.view']);
  });
  it('HEAD uses the GET scope', () => {
    expect(scopeForRoute('HEAD', '/admin/summary')).toBe('overview.view');
    expect(scopeForRoute('POST', '/admin/summary')).toBeUndefined();
  });
});

describe('referral codes', () => {
  it('look like qvx-a93c4d', () => {
    for (let i = 0; i < 200; i++) expect(generateReferralCode()).toMatch(REFERRAL_CODE_RE);
    expect(REFERRAL_CODE_RE.test('qvx-a93c4d')).toBe(true);
    for (const bad of ['QVX-a93c4d', 'qvx-a93c4', 'qvx-a93c4de', 'qvx-a93c4!', 'xyz-a93c4d', ' qvx-a93c4d']) expect(REFERRAL_CODE_RE.test(bad), bad).toBe(false);
  });
  it('are not all the same', () => {
    expect(new Set(Array.from({ length: 50 }, generateReferralCode)).size).toBeGreaterThan(45);
  });
  it('are matched case-insensitively', () => {
    expect(normalizeCode('  QVX-A93C4D ')).toBe('qvx-a93c4d');
  });
  it('fill the last 7 days with zeros, oldest first', () => {
    const out = lastDays([{ day: '2026-12-10', signups: 3 }, { day: '2026-12-07', signups: 1 }, { day: '2026-11-01', signups: 9 }], 7, '2026-12-10');
    expect(out.map((d) => d.day)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']);
    expect(out.map((d) => d.signups)).toEqual([0, 0, 0, 1, 0, 0, 3]);
  });
});
