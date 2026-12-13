import { describe, expect, it } from 'vitest';
import { chatLink, cleanBody, directKey, hrefFor, isJoinCode, newJoinCode, plainText, pushBody } from '../src/modules/chat/rules.js';

describe('chat rules', () => {
  it('builds the same direct key whoever starts the chat', () => {
    expect(directKey('B-1', 'a-2')).toBe(directKey('A-2', 'b-1'));
    expect(directKey('b', 'a')).toBe('a:b');
  });
  it('cleans a message body', () => {
    expect(cleanBody('  hi\u0000 there\r\nnext  ')).toBe('hi there\nnext');
  });
  it('makes join codes without look-alike characters', () => {
    for (let i = 0; i < 50; i++) {
      const c = newJoinCode();
      expect(c).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{12}$/);
      expect(isJoinCode(c)).toBe(true);
    }
    expect(isJoinCode('short')).toBe(false);
  });
  it('turns small markup into plain text and trims long text', () => {
    expect(plainText('**Bold** and\n- a bullet')).toBe('Bold and a bullet');
    expect(plainText('x'.repeat(500), 20).length).toBe(20);
  });
  it('words a push from the text or what was shared', () => {
    expect(pushBody({ kind: 'text', body: 'Hello', attachment: null })).toBe('Hello');
    expect(pushBody({ kind: 'attachment', body: '', attachment: { type: 'product', id: 'x', title: 'Phone', subtitle: null, priceKobo: null, priceNote: null, imageUrl: null, href: '/p' } as never })).toBe('Shared Phone');
  });
  it('links to the right pages', () => {
    expect(hrefFor('product', 'p1')).toBe('/product/p1');
    expect(hrefFor('lodge', 'slug')).toBe('/lodges/slug');
    expect(hrefFor('roommate_post', 'R1')).toBe('/lodges/roommates/R1');
    expect(hrefFor('seller', 'shop')).toBe('/seller/@shop');
    expect(chatLink('abc')).toBe('/chat/abc');
  });
});
