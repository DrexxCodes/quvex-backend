import type { FastifyBaseLogger } from 'fastify';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { pushToUsers } from './push.js';
import { chatRepository as repo } from './repository.js';
import { CHAT_ROOM_MAX, cleanBody, directKey, isRoomFull, newJoinCode, pushBody, SYNC_MAX } from './rules.js';
import type { ConversationView, ItemType, MemberRow, MessageView, ReportReason, ReportTarget, TargetType } from './types.js';

const roomFull = () => new AppError(409, 'ROOM_FULL', `This room is full. A room holds at most ${CHAT_ROOM_MAX} people.`);
const closed = () => new AppError(409, 'CHAT_CLOSED', 'This chat is closed.');

/** A chat that is not yours does not exist. */
async function mine(userId: string, conversationId: string): Promise<MemberRow> {
  const m = await repo.member(userId, conversationId);
  if (!m) throw notFound('Chat not found');
  return m;
}
async function adminOf(userId: string, conversationId: string): Promise<MemberRow> {
  const m = await mine(userId, conversationId);
  if (m.conversationKind !== 'group') throw badRequest('This is not a room');
  if (m.role !== 'admin') throw forbidden('Only the room admin can do this');
  return m;
}
async function view(userId: string, id: string): Promise<ConversationView> {
  const c = await repo.one(userId, id);
  if (!c) throw notFound('Chat not found');
  return c;
}

/** Tells the other people in a chat about a new line. Runs after the reply is sent and never fails it. */
function announce(conversationId: string, fromMemberId: string, title: string, body: string, log?: FastifyBaseLogger) {
  void repo
    .pushRecipients(conversationId, fromMemberId)
    .then((ids) => pushToUsers(ids, { title, body, conversationId }, log))
    .catch((err: unknown) => log?.warn({ err, conversationId }, 'chat push failed'));
}

export const chatService = {
  async list(userId: string, q: { limit: number; cursor?: string | undefined }) {
    const [page, unread, canAttach] = await Promise.all([
      repo.list(userId, { limit: q.limit, cursor: q.cursor ? decodeKeyset(q.cursor) : null }),
      repo.unreadConversations(userId),
      repo.canAttach(userId),
    ]);
    const last = page.rows.at(-1);
    return {
      items: page.rows.map(({ cursorValue: _c, ...c }) => c),
      nextCursor: page.hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null,
      unread,
      canAttach,
    };
  },

  unread: async (userId: string) => ({ unread: await repo.unreadConversations(userId) }),

  /** Opens (or finds) the chat with whoever owns a product, lodge, roommate post or store. */
  async start(userId: string, target: { type: TargetType; id: string }) {
    const found = await repo.resolveTarget(target.type, target.id);
    if (!found) throw notFound('This listing is not available for chat');
    if (found.ownerId === userId) throw badRequest('This is your own listing');
    const { id } = await repo.openDirect(userId, found.ownerId, directKey(userId, found.ownerId), found.context);
    return { conversation: await view(userId, id) };
  },

  async detail(userId: string, id: string) {
    const m = await mine(userId, id);
    const [conversation, members, code] = await Promise.all([view(userId, id), repo.members(id), m.role === 'admin' && m.conversationKind === 'group' ? repo.inviteCode(id) : null]);
    return { conversation, members, inviteCode: code };
  },

  async messages(userId: string, id: string, q: { cursor?: string | undefined; since?: string | undefined; limit: number }) {
    await mine(userId, id);
    if (q.since) {
      const out = await repo.messagesSince(userId, id, q.since, SYNC_MAX);
      return { items: out.rows, nextCursor: null, hasMore: out.hasMore };
    }
    const out = await repo.messagesBefore(userId, id, q.limit, q.cursor ? decodeKeyset(q.cursor) : null);
    const oldest = out.rows[0];
    return { items: out.rows.map(({ cursorValue: _c, ...m }) => m), nextCursor: out.hasMore && oldest ? encodeKeyset({ t: oldest.cursorValue, id: oldest.id }) : null, hasMore: out.hasMore };
  },

  async send(userId: string, id: string, input: { clientId: string; body: string; attachment?: { type: ItemType; id: string } | undefined }, log?: FastifyBaseLogger) {
    const m = await mine(userId, id);
    if (m.conversationStatus !== 'open') throw closed();
    const body = cleanBody(input.body);
    if (!body && !input.attachment) throw badRequest('Write something or attach an item');
    const attachment = input.attachment ? await repo.ownedItem(userId, input.attachment.type, input.attachment.id) : null;
    if (input.attachment && !attachment) throw badRequest('You can only share your own live listings');
    const out = await repo.insertMessage({ conversationId: id, memberId: m.memberId, clientId: input.clientId, kind: attachment ? 'attachment' : 'text', body, attachment });
    if (out.created) {
      const sender = await repo.displayName(m.memberId);
      announce(id, m.memberId, m.conversationKind === 'group' ? (m.conversationName ?? 'Room') : sender, m.conversationKind === 'group' ? `${sender}: ${pushBody(out.message)}` : pushBody(out.message), log);
    }
    return { message: out.message };
  },

  async read(userId: string, id: string) {
    await mine(userId, id);
    await repo.markRead(userId, id);
    return { ok: true as const };
  },

  async mute(userId: string, id: string, muted: boolean) {
    await mine(userId, id);
    await repo.setMuted(userId, id, muted);
    return { ok: true as const };
  },

  // ----------------------------------------------------------------------------------------- rooms
  /** Peers behind the given direct chats of mine, or a 400 when any of them is not one of my chats. */
  async peers(userId: string, chatIds: string[]): Promise<string[]> {
    const unique = [...new Set(chatIds)];
    const peers = await repo.peersOfDirectChats(userId, unique);
    if (peers.length !== unique.length) throw badRequest('You can only add people you already chat with');
    return peers;
  },

  async createRoom(userId: string, input: { name: string; withChatIds: string[] }, log?: FastifyBaseLogger) {
    const peers = await chatService.peers(userId, input.withChatIds);
    if (peers.length + 1 > CHAT_ROOM_MAX) throw roomFull();
    let id: string;
    const code = newJoinCode();
    try {
      ({ id } = await repo.createRoom(userId, input.name.trim(), peers, code));
    } catch (err) {
      if (isRoomFull(err)) throw roomFull();
      throw err;
    }
    const m = await mine(userId, id);
    announce(id, m.memberId, input.name.trim(), `${await repo.displayName(m.memberId)} added you to this room`, log);
    return { conversation: await view(userId, id), inviteCode: code };
  },

  async addMembers(userId: string, id: string, withChatIds: string[], log?: FastifyBaseLogger) {
    const m = await adminOf(userId, id);
    if (m.conversationStatus !== 'open') throw closed();
    const peers = await chatService.peers(userId, withChatIds);
    try {
      const out = await repo.addMembers(id, peers);
      if (out.added.length) announce(id, m.memberId, m.conversationName ?? 'Room', `${await repo.displayName(m.memberId)} added you to this room`, log);
    } catch (err) {
      if (isRoomFull(err)) throw roomFull();
      throw err;
    }
    return chatService.detail(userId, id);
  },

  async preview(code: string) {
    const r = await repo.roomByCode(code);
    if (!r || r.status !== 'open') throw notFound('This invite link is not valid any more');
    return { name: r.name, memberCount: r.memberCount, full: r.memberCount >= CHAT_ROOM_MAX, max: CHAT_ROOM_MAX };
  },

  async join(userId: string, code: string) {
    try {
      const r = await repo.joinByCode(userId, code);
      if (r.result === 'not_found' || r.result === 'closed') throw notFound('This invite link is not valid any more');
      if (r.result === 'removed') throw forbidden('You were removed from this room');
      return { conversationId: r.id!, joined: r.result === 'joined' };
    } catch (err) {
      if (isRoomFull(err)) throw roomFull();
      throw err;
    }
  },

  async leave(userId: string, id: string) {
    const m = await mine(userId, id);
    if (m.conversationKind !== 'group') throw badRequest('You cannot leave a one-to-one chat');
    await repo.removeMember(id, m.memberId, false);
    return { ok: true as const };
  },

  async removeMember(userId: string, id: string, memberId: string) {
    const m = await adminOf(userId, id);
    if (memberId === m.memberId) throw badRequest('Use Leave room to leave');
    const out = await repo.removeMember(id, memberId, true);
    if (!out.message && !out.closed) throw notFound('That person is not in this room');
    return { ok: true as const };
  },

  async rename(userId: string, id: string, name: string) {
    await adminOf(userId, id);
    await repo.rename(id, name.trim());
    return { conversation: await view(userId, id) };
  },

  async invite(userId: string, id: string, action: 'create' | 'disable') {
    const m = await adminOf(userId, id);
    if (m.conversationStatus !== 'open') throw closed();
    const code = action === 'create' ? newJoinCode() : null;
    await repo.setInvite(id, code);
    return { inviteCode: code };
  },

  // ----------------------------------------------------------------------------------------- reports, items, profile
  async report(userId: string, id: string, input: { target: ReportTarget; reason: ReportReason; details: string | null }) {
    const res = await repo.report(userId, id, input.target, input.reason, input.details);
    if (res === 'not_found') throw notFound('Chat or person not found');
    if (res === 'self') throw badRequest('You cannot report yourself');
    if (res === 'duplicate') throw conflict('You already reported this. Our team will look at it.');
    return { ok: true as const };
  },

  async catalog(userId: string, q: { kind: ItemType; q?: string | undefined; limit: number }) {
    return repo.catalog(userId, q.kind, q.q || undefined, q.limit);
  },

  async attachment(type: ItemType, id: string) {
    const item = await repo.itemDetail(type, id);
    if (!item) throw notFound('This item is gone');
    return { item };
  },

  /** The side panel. Only people in the chat can look, and only at people in the same chat. */
  async profile(userId: string, id: string, memberId: string) {
    await mine(userId, id);
    const p = await repo.profile(id, memberId);
    if (!p) throw notFound('That person is not in this chat');
    return { profile: p };
  },

  async evidence(reportId: string) {
    const evidence = await repo.evidence(reportId);
    if (!evidence) throw notFound('No chat evidence on this report');
    return { evidence };
  },
};

export type { MessageView };
