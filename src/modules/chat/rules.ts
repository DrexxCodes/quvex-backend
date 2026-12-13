import { randomInt } from 'node:crypto';
import type { Attachment, ItemType } from './types.js';

/** A room never holds more than this many people. The database enforces the same number (sql/045_chat.sql). */
export const CHAT_ROOM_MAX = 10;
export const MESSAGE_MAX = 2000;
/** How many of the latest messages are copied next to a report. */
export const EVIDENCE_MESSAGES = 40;
/** Page sizes. */
export const MESSAGE_PAGE = 30;
export const SYNC_MAX = 200;

/** One direct chat per pair, whoever starts it: the two ids, lowercase, smaller first. */
export const directKey = (a: string, b: string): string => [a.toLowerCase(), b.toLowerCase()].sort().join(':');

/** Control characters out, line breaks kept, edges trimmed. */
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
export const cleanBody = (s: string): string => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** 12 characters from an alphabet without look-alikes (no 0/O, 1/I/L). */
export const newJoinCode = (): string => Array.from({ length: 12 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
export const isJoinCode = (s: string): boolean => /^[A-Za-z0-9]{8,24}$/.test(s);

/** Product descriptions are small markup ("**bold**", "- " bullets). A card or a push shows plain text. */
export const plainText = (s: string | null | undefined, max = 400): string => {
  const t = (s ?? '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1$2').replace(/^\s*(?:[-*]|\d+[.)])\s+/gm, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** The line a push shows: the words, or what was shared. */
export function pushBody(m: { kind: string; body: string; attachment: Attachment | null }): string {
  const text = plainText(m.body, 140);
  if (m.attachment && !text) return `Shared ${m.attachment.title}`;
  return text || 'New message';
}

export const hrefFor = (type: ItemType | 'seller', key: string): string =>
  type === 'product' ? `/product/${key}` : type === 'lodge' ? `/lodges/${key}` : type === 'roommate_post' ? `/lodges/roommates/${key}` : `/seller/@${key}`;

export const chatLink = (conversationId: string): string => `/chat/${conversationId}`;

/** True for the database error the member-limit trigger raises. */
export const isRoomFull = (err: unknown): boolean => typeof err === 'object' && err !== null && (err as { code?: string }).code === '23514' && String((err as { message?: string }).message).includes('chat_room_full');
