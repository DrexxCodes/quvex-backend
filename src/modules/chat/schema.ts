import { z } from 'zod';
import { CHAT_ROOM_MAX, MESSAGE_MAX } from './rules.js';

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});
export const okResponse = z.object({ ok: z.literal(true) });
export const idParams = z.object({ id: z.uuid() });
export const memberParams = z.object({ id: z.uuid(), memberId: z.uuid() });
export const attachmentParams = z.object({ type: z.enum(['product', 'lodge', 'roommate_post']), id: z.uuid() });
export const codeParams = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9]{8,24}$/, 'Not a valid invite code') });

const itemType = z.enum(['product', 'lodge', 'roommate_post']);
const badge = z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable();

// ------------------------------------------------------------------------------------------- requests
export const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(30), cursor: z.string().max(400).optional() });

/** Open a chat from the thing it is about. The server finds the person behind it. */
export const startBody = z
  .object({ target: z.object({ type: z.enum(['seller', 'product', 'lodge', 'roommate_post']), id: z.uuid() }).strict() })
  .strict();

export const messagesQuery = z
  .object({
    /** Older messages: the cursor of the oldest one you have. */
    cursor: z.string().max(400).optional(),
    /** Catching up: everything after this time. */
    since: z.iso.datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30),
  })
  .refine((q) => !(q.cursor && q.since), 'Send either cursor or since');

export const sendBody = z
  .object({
    clientId: z.uuid(),
    body: z.string().max(MESSAGE_MAX).default(''),
    attachment: z.object({ type: itemType, id: z.uuid() }).strict().optional(),
  })
  .strict()
  .refine((b) => b.body.trim().length > 0 || b.attachment, { message: 'Write something or attach an item', path: ['body'] });

export const muteBody = z.object({ muted: z.boolean() }).strict();

export const createRoomBody = z
  .object({
    name: z.string().trim().min(2).max(60),
    /** Direct chats of mine; the people in them are added. */
    withChatIds: z.array(z.uuid()).min(1).max(CHAT_ROOM_MAX - 1),
  })
  .strict();
export const addMembersBody = z.object({ withChatIds: z.array(z.uuid()).min(1).max(CHAT_ROOM_MAX - 1) }).strict();
export const renameBody = z.object({ name: z.string().trim().min(2).max(60) }).strict();
export const inviteBody = z.object({ action: z.enum(['create', 'disable']) }).strict();
export const joinBody = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9]{8,24}$/, 'Not a valid invite code') }).strict();

export const reportBody = z
  .object({
    target: z.discriminatedUnion('type', [z.object({ type: z.literal('user'), memberId: z.uuid() }).strict(), z.object({ type: z.literal('room') }).strict()]),
    reason: z.enum(['off_platform', 'scam', 'abuse', 'spam', 'unsafe', 'other']),
    details: z.string().trim().max(500).nullish().transform((v) => v || null),
  })
  .strict();

export const catalogQuery = z.object({ kind: itemType.default('product'), q: z.string().trim().max(80).optional(), limit: z.coerce.number().int().min(1).max(50).default(30) });

// ------------------------------------------------------------------------------------------- responses
export const person = z.object({
  memberId: z.uuid(), name: z.string(), avatarSeed: z.string(), avatarKind: z.enum(['buyer', 'seller']), logoUrl: z.string().nullable(), badge, username: z.string().nullable(), role: z.enum(['admin', 'member']),
});
const context = z
  .object({ type: z.enum(['product', 'lodge', 'roommate_post', 'seller']), id: z.string(), title: z.string(), imageUrl: z.string().nullable(), href: z.string() })
  .nullable();
export const attachment = z.object({
  type: itemType, id: z.string(), title: z.string(), subtitle: z.string().nullable(), priceKobo: z.number().int().nullable(), priceNote: z.string().nullable(), imageUrl: z.string().nullable(), href: z.string(),
});
export const conversation = z.object({
  id: z.uuid(), kind: z.enum(['direct', 'group']), name: z.string().nullable(), status: z.enum(['open', 'closed']),
  myMemberId: z.uuid(), myRole: z.enum(['admin', 'member']), muted: z.boolean(), unread: z.number().int(), memberCount: z.number().int(),
  peer: person.nullable(), previews: z.array(z.object({ seed: z.string(), kind: z.enum(['buyer', 'seller']), logoUrl: z.string().nullable() })),
  lastMessage: z.object({ preview: z.string(), at: z.string(), mine: z.boolean() }).nullable(), context, activityAt: z.string(), createdAt: z.string(),
});
export const message = z.object({
  id: z.uuid(), clientId: z.uuid().nullable(), conversationId: z.uuid(), senderMemberId: z.uuid().nullable(), kind: z.enum(['text', 'attachment', 'system']), body: z.string(), attachment: attachment.nullable(), createdAt: z.string(),
});

export const listResponse = z.object({ items: z.array(conversation), nextCursor: z.string().nullable(), unread: z.number().int(), canAttach: z.boolean() });
export const unreadResponse = z.object({ unread: z.number().int() });
export const conversationResponse = z.object({ conversation });
export const detailResponse = z.object({ conversation, members: z.array(person), inviteCode: z.string().nullable() });
export const messagesResponse = z.object({ items: z.array(message), nextCursor: z.string().nullable(), hasMore: z.boolean() });
export const messageResponse = z.object({ message });
export const roomResponse = z.object({ conversation, inviteCode: z.string() });
export const joinResponse = z.object({ conversationId: z.uuid(), joined: z.boolean() });
export const previewResponse = z.object({ name: z.string(), memberCount: z.number().int(), full: z.boolean(), max: z.number().int() });
export const inviteResponse = z.object({ inviteCode: z.string().nullable() });
export const catalogResponse = z.object({ items: z.array(attachment), counts: z.object({ product: z.number().int(), lodge: z.number().int(), roommate_post: z.number().int() }) });
export const attachmentDetailResponse = z.object({
  item: attachment.extend({
    description: z.string(), photos: z.array(z.string()), facts: z.array(z.object({ label: z.string(), value: z.string() })), available: z.boolean(), ownerName: z.string().nullable(),
  }),
});
export const profileResponse = z.object({
  profile: z.object({
    person, bio: z.string().nullable(), coverUrl: z.string().nullable(), kind: z.enum(['merchant', 'lodge_agent', 'student']).nullable(), joinedAt: z.string().nullable(),
    store: z.object({ username: z.string(), storeName: z.string() }).nullable(), recent: z.array(attachment),
  }),
});
export const evidenceResponse = z.object({
  evidence: z.object({
    conversationKind: z.enum(['direct', 'group']), conversationName: z.string().nullable(),
    members: z.array(z.object({ memberId: z.string(), name: z.string(), email: z.string().nullable() })),
    messages: z.array(z.object({ at: z.string(), from: z.string(), memberId: z.string().nullable(), kind: z.string(), body: z.string(), attachment: z.string().nullable() })),
    createdAt: z.string(),
  }),
});
