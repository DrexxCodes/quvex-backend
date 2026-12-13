/** Database tests for chat: direct dedupe, the 10-person room limit, join codes, admin hand-over, unread, reports, catalog. Needs TEST_DATABASE_URL (it DROPS schemas). */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { authRepository as AuthRepo } from '../src/modules/auth/repository.js';
import type { chatService as ChatSvc } from '../src/modules/chat/service.js';
import { resetDatabase } from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;
const id = (n: number) => `88888888-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SELLER = id(1), BUYER = id(2), BUYER2 = id(3), AGENT = id(4), ADMIN = id(5);
const crowd = Array.from({ length: 12 }, (_, i) => id(100 + i));

vi.mock('../src/modules/chat/push.js', () => ({ pushToUsers: vi.fn(async () => undefined) }));

describe.skipIf(!url)('chat database', () => {
  let c: pg.Client;
  let chat: typeof ChatSvc;
  let auth: AuthRepoType;
  type AuthRepoType = typeof AuthRepo;
  let bizSeller: string, bizAgent: string, product: string, lodge: string;

  const send = async (user: string, conv: string, body: string) => (await chat.send(user, conv, { clientId: randomUUID(), body })).message;
  const open = async (user: string, type: 'product' | 'lodge', target: string) => (await chat.start(user, { type, id: target })).conversation;
  const room = async (user: string, name: string, withChatIds: string[]) => {
    const r = await chat.createRoom(user, { name, withChatIds });
    return { id: r.conversation.id, memberCount: r.conversation.memberCount, kind: r.conversation.kind, code: r.inviteCode };
  };

  beforeAll(async () => {
    c = new pg.Client({ connectionString: url });
    await c.connect();
    await resetDatabase(c);
    for (const [i, u] of [SELLER, BUYER, BUYER2, AGENT, ADMIN, ...crowd].entries()) await c.query('insert into auth.users (id, email) values ($1, $2)', [u, `chat${i}@x.com`]);
    await c.query(`update public.profiles set role = 'admin' where id = $1`, [ADMIN]);
    process.env.DATABASE_URL = url;
    process.env.SUPABASE_URL = 'https://proj.supabase.co';
    process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
    process.env.APP_URL = 'http://localhost:3000';
    ({ chatService: chat } = await import('../src/modules/chat/service.js'));
    ({ authRepository: auth } = await import('../src/modules/auth/repository.js'));
    const mk = async (user: string, kind: 'merchant' | 'lodge_agent', name: string) => {
      const r = await auth.createBusiness(user, { storeName: name, username: name.toLowerCase().replace(/\W/g, '_'), kind, contactPhone: '08011111111', whatsapp: '08011111111' });
      if (!r.ok) throw new Error(r.reason);
      return r.business.id;
    };
    bizSeller = await mk(SELLER, 'merchant', 'Chat Store');
    bizAgent = await mk(AGENT, 'lodge_agent', 'Chat Homes');
    const cat = (await c.query(`insert into public.categories (name, slug, sort_order) values ('Chat Cat', 'chat-cat', 0) returning id`)).rows[0].id;
    product = (await c.query(`insert into public.products (business_id, category_id, title, price_kobo, status, published_at) values ($1, $2, 'Chat Phone', 5000000, 'active', now()) returning id`, [bizSeller, cat])).rows[0].id;
    lodge = (await c.query(
      `insert into public.lodge_listings (business_id, slug, title, description, status, annual_rent_kobo, state, zone, published_at, expires_at) values ($1, $2, 'Chat Lodge', 'A clean room near campus with water', 'active', 20000000, 'Anambra', 'Ifite', now(), now() + interval '30 days') returning id`,
      [bizAgent, `chat-lodge-${randomUUID().slice(0, 6)}`],
    )).rows[0].id;
  });
  afterAll(async () => {
    const { closeDb } = await import('../src/providers/supabase/index.js');
    await closeDb();
    await c.end();
  });

  describe('direct chats', () => {
    it('opens one chat per pair, whoever asks and whatever they ask about', async () => {
      const a = await open(BUYER, 'product', product);
      const b = await open(BUYER, 'product', product);
      expect(b.id).toBe(a.id);
      expect((await c.query(`select count(*)::int as n from public.chat_conversations where kind = 'direct'`)).rows[0].n).toBe(1);
      expect((await c.query(`select count(*)::int as n from public.chat_members where conversation_id = $1`, [a.id])).rows[0].n).toBe(2);
    });
    it('refuses a chat with yourself and an unknown listing', async () => {
      await expect(chat.start(SELLER, { type: 'product', id: product })).rejects.toThrow(/own listing/);
      await expect(chat.start(BUYER, { type: 'product', id: randomUUID() })).rejects.toThrow(/not available/);
    });
    it('dedupes a resent message by clientId and counts unread for the other side only', async () => {
      const conv = await open(BUYER, 'lodge', lodge);
      const clientId = randomUUID();
      const m1 = (await chat.send(BUYER, conv.id, { clientId, body: 'Is it still available?' })).message;
      const m2 = (await chat.send(BUYER, conv.id, { clientId, body: 'Is it still available?' })).message;
      expect(m2.id).toBe(m1.id);
      expect((await chat.unread(AGENT)).unread).toBe(1);
      expect((await chat.unread(BUYER)).unread).toBe(0);
      await chat.read(AGENT, conv.id);
      expect((await chat.unread(AGENT)).unread).toBe(0);
    });
    it('keeps strangers out', async () => {
      const conv = await open(BUYER, 'lodge', lodge);
      await expect(chat.detail(BUYER2, conv.id)).rejects.toThrow(/not found/i);
      await expect(send(BUYER2, conv.id, 'hi')).rejects.toThrow(/not found/i);
    });
    it('pages history and syncs by timestamp', async () => {
      const conv = await open(BUYER2, 'product', product);
      for (let i = 0; i < 5; i++) await send(BUYER2, conv.id, `m${i}`);
      const page = await chat.messages(BUYER2, conv.id, { limit: 3 });
      expect(page.items.length).toBe(3);
      expect(page.hasMore).toBe(true);
      const older = await chat.messages(BUYER2, conv.id, { limit: 3, cursor: page.nextCursor ?? undefined });
      expect(older.items.length).toBe(2);
      const since = await chat.messages(BUYER2, conv.id, { limit: 30, since: new Date(Date.now() - 60_000).toISOString() });
      expect(since.items.length).toBe(5);
    });
  });

  describe('rooms', () => {
    const mkRoom = room;
    let direct: string[] = [];
    it('is built from your own chats, so you can only add people you already talk to', async () => {
      direct = [(await open(BUYER, 'product', product)).id];
      const r = await room(BUYER, 'Study group', direct);
      expect(r.kind).toBe('group');
      expect(r.memberCount).toBe(2);
      await expect(chat.createRoom(BUYER2, { name: 'Sneaky', withChatIds: direct })).rejects.toThrow();
    });
    it('holds at most 10 people, in the service and in the database', async () => {
      const room = await mkRoom(BUYER, 'Big room', direct);
      const roomId = room.id;
      const invite = room.code;
      // seller + buyer are in; 8 more fill it
      for (const u of crowd.slice(0, 8)) await chat.join(u, invite);
      expect((await chat.detail(BUYER, roomId)).conversation.memberCount).toBe(10);
      await expect(chat.join(crowd[8]!, invite)).rejects.toMatchObject({ code: 'ROOM_FULL' });
      // the trigger holds even when the service is bypassed
      await expect(c.query(`insert into public.chat_members (conversation_id, user_id, role) values ($1, $2, 'member')`, [roomId, crowd[9]])).rejects.toThrow(/chat_room_full/);
    });
    it('joins through a code once, and a disabled code stops working', async () => {
      const room = await mkRoom(BUYER2, 'Code room', [(await open(BUYER2, 'product', product)).id]);
      const code = room.code;
      const first = await chat.join(crowd[10]!, code);
      const again = await chat.join(crowd[10]!, code);
      expect(first.joined).toBe(true);
      expect(again).toMatchObject({ conversationId: first.conversationId, joined: false });
      await chat.invite(BUYER2, room.id, 'disable');
      await expect(chat.join(crowd[11]!, code)).rejects.toThrow();
    });
    it('lets only the admin remove people, and a removed person cannot rejoin', async () => {
      const room = await mkRoom(BUYER, 'Rules room', direct);
      const code = room.code;
      await chat.join(crowd[0]!, code);
      const d = await chat.detail(BUYER, room.id);
      const joinedMember = d.members.length;
      expect(joinedMember).toBeGreaterThan(2);
      const target = d.members.find((m) => m.memberId !== d.conversation.myMemberId && m.role === 'member' && m.name !== 'x')!;
      await expect(chat.removeMember(crowd[0]!, room.id, target.memberId)).rejects.toThrow(/admin/i);
      await chat.removeMember(BUYER, room.id, target.memberId);
      const left = (await c.query(`select user_id, removed from public.chat_members where id = $1`, [target.memberId])).rows[0];
      expect(left.removed).toBe(true);
      await expect(chat.join(left.user_id, code)).rejects.toThrow();
    });
    it('hands the admin role on when the admin leaves, and closes an empty room', async () => {
      const room = await mkRoom(BUYER, 'Leaving room', direct);
      await chat.leave(BUYER, room.id);
      const roles = (await c.query(`select user_id, role from public.chat_members where conversation_id = $1 and left_at is null`, [room.id])).rows;
      expect(roles).toHaveLength(1);
      expect(roles[0].role).toBe('admin');
      await chat.leave(roles[0].user_id, room.id);
      expect((await c.query(`select status from public.chat_conversations where id = $1`, [room.id])).rows[0].status).toBe('closed');
    });
    it('hides history from before someone joined', async () => {
      const room = await mkRoom(BUYER, 'History room', direct);
      await send(BUYER, room.id, 'before you');
      const code = room.code;
      await chat.join(crowd[1]!, code);
      await send(BUYER, room.id, 'after you');
      const seen = await chat.messages(crowd[1]!, room.id, { limit: 30 });
      const texts = seen.items.filter((m) => m.kind === 'text').map((m) => m.body);
      expect(texts).toEqual(['after you']);
    });
  });

  describe('reports', () => {
    it('files a report on a person with the last messages kept as evidence', async () => {
      const conv = await open(BUYER, 'product', product);
      await send(SELLER, conv.id, 'Pay me on WhatsApp instead');
      const d = await chat.detail(BUYER, conv.id);
      const other = d.members.find((m) => m.memberId !== d.conversation.myMemberId)!;
      const r = await chat.report(BUYER, conv.id, { target: { type: 'user', memberId: other.memberId }, reason: 'off_platform', details: 'Wants to move off Quvex' });
      expect(r).toEqual({ ok: true });
      const row = (await c.query(`select target_type, reason from public.reports where reporter_id = $1 order by created_at desc limit 1`, [BUYER])).rows[0];
      expect(row).toMatchObject({ target_type: 'chat_user', reason: 'off_platform' });
      const rep = (await c.query(`select id from public.reports where reporter_id = $1 order by created_at desc limit 1`, [BUYER])).rows[0].id as string;
      const ev = await chat.evidence(rep);
      expect(ev.evidence.messages.some((m: { body: string }) => m.body.includes('WhatsApp'))).toBe(true);
    });
    it('does not let you report yourself', async () => {
      const conv = await open(BUYER, 'product', product);
      const d = await chat.detail(BUYER, conv.id);
      await expect(chat.report(BUYER, conv.id, { target: { type: 'user', memberId: d.conversation.myMemberId }, reason: 'spam', details: null })).rejects.toThrow();
    });
  });

  describe('attachments and catalog', () => {
    it('lets a seller attach their own product and lists it in the catalog', async () => {
      const cat = await chat.catalog(SELLER, { kind: 'product', limit: 20 });
      expect(JSON.stringify(cat)).toContain('Chat Phone');
      const conv = await open(BUYER, 'product', product);
      const m = (await chat.send(SELLER, conv.id, { clientId: randomUUID(), body: '', attachment: { type: 'product', id: product } })).message;
      expect(m.kind).toBe('attachment');
      expect(m.attachment?.title).toBe('Chat Phone');
      const detail = await chat.attachment('product', product);
      expect(JSON.stringify(detail)).toContain('Chat Phone');
    });
    it('refuses to attach something you do not own', async () => {
      const conv = await open(BUYER, 'product', product);
      await expect(chat.send(BUYER, conv.id, { clientId: randomUUID(), body: 'x', attachment: { type: 'product', id: product } })).rejects.toThrow();
    });
    it('opens the panel of a buyer (no store) without error', async () => {
      const conv = await open(BUYER, 'product', product);
      const d = await chat.detail(SELLER, conv.id);
      const buyer = d.members.find((m) => m.memberId !== d.conversation.myMemberId)!;
      const p = await chat.profile(SELLER, conv.id, buyer.memberId);
      expect(p.profile.store).toBeNull();
      expect(p.profile.recent).toEqual([]);
      const rooms = await chat.catalog(BUYER, { kind: 'roommate_post', limit: 10 });
      expect(rooms.items).toEqual([]);
    });
    it('shows the seller panel with their live items', async () => {
      const conv = await open(BUYER, 'product', product);
      const d = await chat.detail(BUYER, conv.id);
      const other = d.members.find((m) => m.memberId !== d.conversation.myMemberId)!;
      const p = await chat.profile(BUYER, conv.id, other.memberId);
      expect(JSON.stringify(p)).toContain('Chat Phone');
    });
  });
});
