import { describe, expect, it } from 'vitest';
import { isOwnPhoto } from '../src/modules/verification/service.js';
import { ID_TYPES_BY_KIND } from '../src/modules/verification/types.js';
import { contactMessage, matchesLookingAs, moveInError, TRANSITIONS } from '../src/modules/roommates/rules.js';
import { contactMessageFor } from '../src/modules/lodges/rules.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('private photo paths', () => {
  it('accepts a file in the person\'s own folder', () => {
    expect(isOwnPhoto(USER, `${USER}/${OTHER}.jpg`)).toBe(true);
    expect(isOwnPhoto(USER, `${USER}/selfie.webp`)).toBe(true);
  });
  it('refuses someone else\'s folder, traversal, other file types and nothing', () => {
    expect(isOwnPhoto(USER, `${OTHER}/a.jpg`)).toBe(false);
    expect(isOwnPhoto(USER, `${USER}/../${OTHER}/a.jpg`)).toBe(false);
    expect(isOwnPhoto(USER, `${USER}/a.pdf`)).toBe(false);
    expect(isOwnPhoto(USER, `${USER}/nested/a.jpg`)).toBe(false);
    expect(isOwnPhoto(USER, null)).toBe(false);
    expect(isOwnPhoto(USER, '')).toBe(false);
  });
});

describe('which document counts for which badge', () => {
  it('lets a student use a school document and a business a government ID', () => {
    expect(ID_TYPES_BY_KIND.student).toEqual(['student_id', 'smart_card', 'fees_receipt']);
    expect(ID_TYPES_BY_KIND.merchant).toContain('nin');
    expect(ID_TYPES_BY_KIND.merchant).not.toContain('student_id');
    expect(ID_TYPES_BY_KIND.lodge_agent).toEqual(ID_TYPES_BY_KIND.merchant);
  });
});

describe('roommate rules', () => {
  it('matches same gender, and "any" preference, never the other gender', () => {
    expect(matchesLookingAs('female', 'female', 'female')).toBe(true);
    expect(matchesLookingAs('female', 'female', 'any')).toBe(true);
    expect(matchesLookingAs('female', 'female', 'male')).toBe(false);
    expect(matchesLookingAs('female', 'male', 'any')).toBe(false);
  });
  it('writes the WhatsApp message with the reference', () => {
    expect(contactMessage('RM-ABC234', 'Ifite')).toContain('Ref #RM-ABC234');
    expect(contactMessage('RM-ABC234', 'Ifite')).toMatch(/^Hello, I saw your roommate request on Quvex/);
    expect(contactMessageFor('Nice room', 'nice-room-a1b2c3')).toContain('Ref #A1B2C3');
  });
  it('checks the move-in date', () => {
    const today = new Date('2026-12-10T10:00:00Z');
    expect(moveInError('2026-12-10', today)).toBeNull();
    expect(moveInError('2026-12-09', today)).toMatch(/past/);
    expect(moveInError('2028-12-10', today)).toMatch(/too far/);
    expect(moveInError('not-a-date', today)).toMatch(/valid/);
  });
  it('lets a post be renewed only from live or expired and removed from any open state', () => {
    expect(TRANSITIONS.renew.from).toEqual(['active', 'expired']);
    expect(TRANSITIONS.fill.to).toBe('filled');
    expect(TRANSITIONS.remove.from).not.toContain('removed');
  });
});
