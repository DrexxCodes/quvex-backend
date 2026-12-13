import type pg from 'pg';
import { escapeLike } from '../../lib/sql.js';
import { db } from '../../providers/supabase/index.js';
import { EVIDENCE_MESSAGES, hrefFor, plainText } from './rules.js';
import type { Attachment, AttachmentDetail, AvatarPreview, Badge, ChatContext, ConversationView, Evidence, ItemType, MemberRole, MemberRow, MessageView, PeerProfile, Person, ReportReason, TargetType } from './types.js';

type Q = Pick<pg.Pool, 'query'>;

async function inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const num = (v: string | number | null): number | null => (v === null ? null : Number(v));

// ------------------------------------------------------------------------------------------------ how a person looks inside a chat
// A seller is shown by store name and logo (seeded by username, like everywhere else); anyone else by first name and a generated avatar seeded
// by a hash, so neither an email nor a profile id reaches the other side.
const PERSON_COLS = `m.id as member_id, m.role as member_role,
  coalesce(b.store_name, nullif(split_part(btrim(coalesce(pr.full_name, '')), ' ', 1), ''), 'Quvex user') as p_name,
  case when b.id is not null then b.username::text else md5(m.user_id::text) end as p_seed,
  (b.id is not null) as p_seller, b.logo_url as p_logo, coalesce(b.badge, pr.badge) as p_badge, b.username::text as p_username`;
const PERSON_JOINS = 'join public.profiles pr on pr.id = m.user_id left join public.businesses b on b.owner_id = m.user_id and b.status <> \'banned\'';

interface PersonRow {
  member_id: string;
  member_role: MemberRole;
  p_name: string;
  p_seed: string;
  p_seller: boolean;
  p_logo: string | null;
  p_badge: Badge | null;
  p_username: string | null;
}
const person = (r: PersonRow): Person => ({ memberId: r.member_id, name: r.p_name, avatarSeed: r.p_seed, avatarKind: r.p_seller ? 'seller' : 'buyer', logoUrl: r.p_logo, badge: r.p_badge, username: r.p_username, role: r.member_role });

// ------------------------------------------------------------------------------------------------ conversations list
interface ConversationRow {
  id: string;
  kind: 'direct' | 'group';
  name: string | null;
  status: 'open' | 'closed';
  context: ChatContext | null;
  activity_at: Date;
  cursor_value: string;
  last_message_preview: string | null;
  last_message_at: Date | null;
  last_message_member: string | null;
  created_at: Date;
  my_member_id: string;
  my_role: MemberRole;
  muted: boolean;
  unread: number;
  member_count: number;
  peer: PersonRow | null;
}

const CONVERSATIONS_SQL = `
  select c.id, c.kind, c.name, c.status, c.context, c.activity_at, c.activity_at::text as cursor_value, c.last_message_preview, c.last_message_at, c.last_message_member, c.created_at,
         me.id as my_member_id, me.role as my_role, me.muted,
         (select count(*)::int from (select 1 from public.chat_messages x
            where x.conversation_id = c.id and x.created_at > me.last_read_at and x.created_at >= me.visible_from and x.kind <> 'system' and x.sender_member_id is distinct from me.id limit 100) u) as unread,
         (select count(*)::int from public.chat_members cm where cm.conversation_id = c.id and cm.left_at is null) as member_count,
         (select to_jsonb(t) from (select ${PERSON_COLS} from public.chat_members m ${PERSON_JOINS}
            where c.kind = 'direct' and m.conversation_id = c.id and m.user_id <> me.user_id limit 1) t) as peer
    from public.chat_members me
    join public.chat_conversations c on c.id = me.conversation_id
   where me.user_id = $1 and me.left_at is null`;

function conversation(r: ConversationRow, previews: AvatarPreview[]): ConversationView {
  return {
    id: r.id, kind: r.kind, name: r.name, status: r.status, myMemberId: r.my_member_id, myRole: r.my_role, muted: r.muted, unread: r.unread, memberCount: r.member_count,
    peer: r.peer ? person(r.peer) : null, previews,
    lastMessage: r.last_message_at && r.last_message_preview !== null ? { preview: r.last_message_preview, at: r.last_message_at.toISOString(), mine: r.last_message_member === r.my_member_id } : null,
    context: r.context, activityAt: r.activity_at.toISOString(), createdAt: r.created_at.toISOString(),
  };
}

/** Three faces for each room, in one query. */
async function previewsFor(ids: string[], q: Q = db()): Promise<Map<string, AvatarPreview[]>> {
  const out = new Map<string, AvatarPreview[]>();
  if (!ids.length) return out;
  const { rows } = await q.query<{ conversation_id: string; seed: string; seller: boolean; logo: string | null }>(
    `select t.conversation_id, t.seed, t.seller, t.logo from (
       select m.conversation_id, row_number() over (partition by m.conversation_id order by m.joined_at, m.id) as n,
              case when b.id is not null then b.username::text else md5(m.user_id::text) end as seed, (b.id is not null) as seller, b.logo_url as logo
         from public.chat_members m left join public.businesses b on b.owner_id = m.user_id and b.status <> 'banned'
        where m.conversation_id = any($1::uuid[]) and m.left_at is null) t
      where t.n <= 3 order by t.conversation_id, t.n`,
    [ids],
  );
  for (const r of rows) {
    const list = out.get(r.conversation_id) ?? [];
    list.push({ seed: r.seed, kind: r.seller ? 'seller' : 'buyer', logoUrl: r.logo });
    out.set(r.conversation_id, list);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ messages
interface MessageRow {
  id: string;
  client_id: string | null;
  conversation_id: string;
  sender_member_id: string | null;
  kind: 'text' | 'attachment' | 'system';
  body: string;
  attachment: Attachment | null;
  created_at: Date;
  cursor_value: string;
}
const MESSAGE_COLS = 'msg.id, msg.client_id, msg.conversation_id, msg.sender_member_id, msg.kind, msg.body, msg.attachment, msg.created_at, msg.created_at::text as cursor_value';
const message = (r: MessageRow): MessageView => ({ id: r.id, clientId: r.client_id, conversationId: r.conversation_id, senderMemberId: r.sender_member_id, kind: r.kind, body: r.body, attachment: r.attachment, createdAt: r.created_at.toISOString() });

// ------------------------------------------------------------------------------------------------ items people can attach or open
interface ItemRow {
  type: ItemType;
  id: string;
  title: string;
  subtitle: string | null;
  price_kobo: string | null;
  price_note: string | null;
  image: string | null;
  key: string;
  ts: Date;
}
const item = (r: ItemRow): Attachment => ({ type: r.type, id: r.id, title: r.title, subtitle: r.subtitle, priceKobo: num(r.price_kobo), priceNote: r.price_note, imageUrl: r.image, href: hrefFor(r.type, r.key) });

/** The three kinds of thing, each as the same columns. `$owner` filters by business (products, lodges) or author (roommate posts). */
const ITEM_SQL: Record<ItemType, string> = {
  product: `select 'product'::text as type, p.id::text as id, p.title, null::text as subtitle, p.price_kobo::text as price_kobo, null::text as price_note, p.cover_url as image, p.id::text as key, coalesce(p.published_at, p.created_at) as ts
              from public.products p where p.business_id = $1 and public.product_is_listed(p.status, p.business_id)`,
  lodge: `select 'lodge'::text as type, l.id::text as id, l.title, nullif(concat_ws(', ', l.zone, l.campus), '') as subtitle, l.annual_rent_kobo::text as price_kobo, 'per year' as price_note, l.cover_url as image, l.slug as key, coalesce(l.published_at, l.created_at) as ts
              from public.lodge_listings l where l.business_id = $1 and l.status = 'active'`,
  roommate_post: `select 'roommate_post'::text as type, r.id::text as id, 'Bedspace at ' || r.apartment_area as title, 'Ref #' || r.ref as subtitle, r.rent_split_kobo::text as price_kobo, 'your share' as price_note, r.cover_url as image, r.ref as key, coalesce(r.published_at, r.created_at) as ts
              from public.roommate_posts r where r.author_id = $1 and r.status = 'active'`,
};

const first = <T>(rows: T[]): T | null => rows[0] ?? null;

export const chatRepository = {
  // ------------------------------------------------------------------------------------------- list and detail
  async list(userId: string, opts: { limit: number; cursor: { t: string; id: string } | null }): Promise<{ rows: Array<ConversationView & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [userId];
    let cur = '';
    if (opts.cursor) {
      params.push(opts.cursor.t, opts.cursor.id);
      cur = 'and (c.activity_at, c.id) < ($2::timestamptz, $3::uuid)';
    }
    params.push(opts.limit + 1);
    // a direct chat nobody has written in yet is only listed for the person who opened it
    const { rows } = await db().query<ConversationRow>(
      `${CONVERSATIONS_SQL} and (c.kind = 'group' or c.last_message_at is not null or c.created_by = $1) ${cur} order by c.activity_at desc, c.id desc limit $${params.length}`,
      params,
    );
    const page = rows.slice(0, opts.limit);
    const faces = await previewsFor(page.filter((r) => r.kind === 'group').map((r) => r.id));
    return { hasMore: rows.length > opts.limit, rows: page.map((r) => ({ ...conversation(r, faces.get(r.id) ?? []), cursorValue: r.cursor_value })) };
  },

  async one(userId: string, id: string): Promise<ConversationView | null> {
    const { rows } = await db().query<ConversationRow>(`${CONVERSATIONS_SQL} and c.id = $2`, [userId, id]);
    const r = rows[0];
    if (!r) return null;
    const faces = r.kind === 'group' ? await previewsFor([r.id]) : new Map<string, AvatarPreview[]>();
    return conversation(r, faces.get(r.id) ?? []);
  },

  async members(conversationId: string): Promise<Person[]> {
    const { rows } = await db().query<PersonRow>(
      `select ${PERSON_COLS} from public.chat_members m ${PERSON_JOINS} where m.conversation_id = $1 and m.left_at is null order by (m.role = 'admin') desc, m.joined_at, m.id`,
      [conversationId],
    );
    return rows.map(person);
  },

  async inviteCode(conversationId: string): Promise<string | null> {
    const { rows } = await db().query<{ join_code: string | null }>('select join_code from public.chat_conversations where id = $1', [conversationId]);
    return rows[0]?.join_code ?? null;
  },

  /** The caller's place in a chat, or null when they are not in it (a chat that is not yours does not exist). */
  async member(userId: string, conversationId: string, q: Q = db()): Promise<MemberRow | null> {
    const { rows } = await q.query<{ member_id: string; user_id: string; role: MemberRole; muted: boolean; visible_from: Date; kind: 'direct' | 'group'; status: 'open' | 'closed'; name: string | null }>(
      `select m.id as member_id, m.user_id, m.role, m.muted, m.visible_from, c.kind, c.status, c.name
         from public.chat_members m join public.chat_conversations c on c.id = m.conversation_id
        where m.user_id = $1 and m.conversation_id = $2 and m.left_at is null`,
      [userId, conversationId],
    );
    const r = rows[0];
    return r ? { memberId: r.member_id, userId: r.user_id, role: r.role, muted: r.muted, visibleFrom: r.visible_from.toISOString(), conversationKind: r.kind, conversationStatus: r.status, conversationName: r.name } : null;
  },

  async unreadConversations(userId: string): Promise<number> {
    const { rows } = await db().query<{ n: number }>(
      `select count(*)::int as n from public.chat_members me join public.chat_conversations c on c.id = me.conversation_id
        where me.user_id = $1 and me.left_at is null and exists (
          select 1 from public.chat_messages x where x.conversation_id = c.id and x.created_at > me.last_read_at and x.created_at >= me.visible_from and x.kind <> 'system' and x.sender_member_id is distinct from me.id)`,
      [userId],
    );
    return rows[0]?.n ?? 0;
  },

  /** Sellers and anyone with a live roommate post can attach items. */
  async canAttach(userId: string): Promise<boolean> {
    const { rows } = await db().query<{ ok: boolean }>(
      `select exists (select 1 from public.businesses where owner_id = $1 and status <> 'banned') or exists (select 1 from public.roommate_posts where author_id = $1 and status = 'active') as ok`,
      [userId],
    );
    return rows[0]?.ok ?? false;
  },

  // ------------------------------------------------------------------------------------------- starting a chat
  /** Who owns the thing a chat is started from, and what to show as the chat's subject. Null when it is gone or not live. */
  async resolveTarget(type: TargetType, id: string): Promise<{ ownerId: string; context: ChatContext } | null> {
    const base = 'join public.profiles o on o.id = b.owner_id and o.disabled_at is null where b.status <> \'banned\'';
    if (type === 'seller') {
      const { rows } = await db().query<{ owner_id: string; store_name: string; logo_url: string | null; username: string }>(
        `select b.owner_id, b.store_name, b.logo_url, b.username::text as username from public.businesses b ${base} and b.id = $1`, [id]);
      const r = first(rows);
      return r ? { ownerId: r.owner_id, context: { type, id, title: r.store_name, imageUrl: r.logo_url, href: hrefFor('seller', r.username) } } : null;
    }
    if (type === 'product') {
      const { rows } = await db().query<{ owner_id: string; title: string; cover_url: string | null }>(
        `select b.owner_id, p.title, p.cover_url from public.products p join public.businesses b on b.id = p.business_id join public.profiles o on o.id = b.owner_id and o.disabled_at is null
          where p.id = $1 and public.product_is_listed(p.status, p.business_id)`, [id]);
      const r = first(rows);
      return r ? { ownerId: r.owner_id, context: { type, id, title: r.title, imageUrl: r.cover_url, href: hrefFor('product', id) } } : null;
    }
    if (type === 'lodge') {
      const { rows } = await db().query<{ owner_id: string; title: string; cover_url: string | null; slug: string }>(
        `select b.owner_id, l.title, l.cover_url, l.slug from public.lodge_listings l join public.businesses b on b.id = l.business_id join public.profiles o on o.id = b.owner_id and o.disabled_at is null
          where l.id = $1 and l.status = 'active' and b.status <> 'banned'`, [id]);
      const r = first(rows);
      return r ? { ownerId: r.owner_id, context: { type, id, title: r.title, imageUrl: r.cover_url, href: hrefFor('lodge', r.slug) } } : null;
    }
    const { rows } = await db().query<{ owner_id: string; apartment_area: string; cover_url: string | null; ref: string }>(
      `select r.author_id as owner_id, r.apartment_area, r.cover_url, r.ref from public.roommate_posts r join public.profiles o on o.id = r.author_id and o.disabled_at is null
        where r.id = $1 and r.status = 'active'`, [id]);
    const r = first(rows);
    return r ? { ownerId: r.owner_id, context: { type, id, title: `Bedspace at ${r.apartment_area}`, imageUrl: r.cover_url, href: hrefFor('roommate_post', r.ref) } } : null;
  },

  /** The direct chat of a pair: found, or made. A new context replaces the old one so the chat header shows what is being discussed now. */
  async openDirect(me: string, other: string, key: string, context: ChatContext | null): Promise<{ id: string; created: boolean }> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ id: string; created: boolean }>(
        `insert into public.chat_conversations (kind, direct_key, context, created_by) values ('direct', $1, $2::jsonb, $3)
         on conflict (direct_key) do update set context = coalesce(excluded.context, public.chat_conversations.context)
         returning id, (xmax = 0) as created`,
        [key, context ? JSON.stringify(context) : null, me],
      );
      const conv = rows[0]!;
      if (conv.created) {
        await c.query('insert into public.chat_members (conversation_id, user_id) values ($1, $2)', [conv.id, me]);
        await c.query('insert into public.chat_members (conversation_id, user_id) values ($1, $2)', [conv.id, other]);
      }
      return conv;
    });
  },

  // ------------------------------------------------------------------------------------------- messages
  async messagesBefore(userId: string, conversationId: string, limit: number, cursor: { t: string; id: string } | null): Promise<{ rows: Array<MessageView & { cursorValue: string }>; hasMore: boolean }> {
    const params: unknown[] = [userId, conversationId];
    let cur = '';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      cur = 'and (msg.created_at, msg.id) < ($3::timestamptz, $4::uuid)';
    }
    params.push(limit + 1);
    const { rows } = await db().query<MessageRow>(
      `select ${MESSAGE_COLS} from public.chat_messages msg
         join public.chat_members me on me.conversation_id = msg.conversation_id and me.user_id = $1 and me.left_at is null and msg.created_at >= me.visible_from
        where msg.conversation_id = $2 ${cur} order by msg.created_at desc, msg.id desc limit $${params.length}`,
      params,
    );
    const page = rows.slice(0, limit);
    // oldest first inside a page, so the screen reads top to bottom; the cursor points at the oldest row
    return { hasMore: rows.length > limit, rows: page.reverse().map((r) => ({ ...message(r), cursorValue: r.cursor_value })) };
  },

  /** Everything newer than `since`, oldest first (a device catching up after being away). */
  async messagesSince(userId: string, conversationId: string, since: string, limit: number): Promise<{ rows: MessageView[]; hasMore: boolean }> {
    const { rows } = await db().query<MessageRow>(
      `select ${MESSAGE_COLS} from public.chat_messages msg
         join public.chat_members me on me.conversation_id = msg.conversation_id and me.user_id = $1 and me.left_at is null and msg.created_at >= me.visible_from
        where msg.conversation_id = $2 and msg.created_at > $3::timestamptz order by msg.created_at asc, msg.id asc limit $4`,
      [userId, conversationId, since, limit + 1],
    );
    return { hasMore: rows.length > limit, rows: rows.slice(0, limit).map(message) };
  },

  /** Inserts a message. A retry with the same client id returns the first one and says it was not new. */
  async insertMessage(m: { conversationId: string; memberId: string; clientId: string | null; kind: 'text' | 'attachment'; body: string; attachment: Attachment | null }): Promise<{ message: MessageView; created: boolean }> {
    const { rows } = await db().query<MessageRow>(
      `insert into public.chat_messages as msg (conversation_id, sender_member_id, client_id, kind, body, attachment) values ($1, $2, $3, $4, $5, $6::jsonb)
       on conflict (sender_member_id, client_id) where client_id is not null do nothing
       returning ${MESSAGE_COLS}`,
      [m.conversationId, m.memberId, m.clientId, m.kind, m.body, m.attachment ? JSON.stringify(m.attachment) : null],
    );
    if (rows[0]) return { message: message(rows[0]), created: true };
    const again = await db().query<MessageRow>(`select ${MESSAGE_COLS} from public.chat_messages msg where msg.sender_member_id = $1 and msg.client_id = $2`, [m.memberId, m.clientId]);
    return { message: message(again.rows[0]!), created: false };
  },

  async systemMessage(conversationId: string, body: string, q: Q = db()): Promise<MessageView> {
    const { rows } = await q.query<MessageRow>(
      `insert into public.chat_messages as msg (conversation_id, kind, body) values ($1, 'system', $2) returning ${MESSAGE_COLS}`, [conversationId, body]);
    return message(rows[0]!);
  },

  async markRead(userId: string, conversationId: string): Promise<void> {
    await db().query('update public.chat_members set last_read_at = greatest(last_read_at, clock_timestamp()) where user_id = $1 and conversation_id = $2 and left_at is null', [userId, conversationId]);
  },

  async setMuted(userId: string, conversationId: string, muted: boolean): Promise<void> {
    await db().query('update public.chat_members set muted = $3 where user_id = $1 and conversation_id = $2 and left_at is null', [userId, conversationId, muted]);
  },

  /** For the push: who should be told about a new message (not the sender, not muted, not switched off). */
  async pushRecipients(conversationId: string, senderMemberId: string): Promise<string[]> {
    const { rows } = await db().query<{ user_id: string }>(
      `select m.user_id from public.chat_members m join public.profiles p on p.id = m.user_id
        where m.conversation_id = $1 and m.left_at is null and m.id <> $2 and not m.muted and p.disabled_at is null`,
      [conversationId, senderMemberId],
    );
    return rows.map((r) => r.user_id);
  },

  async displayName(memberId: string): Promise<string> {
    const { rows } = await db().query<{ name: string }>(
      `select coalesce(b.store_name, nullif(split_part(btrim(coalesce(pr.full_name, '')), ' ', 1), ''), 'Someone') as name
         from public.chat_members m join public.profiles pr on pr.id = m.user_id left join public.businesses b on b.owner_id = m.user_id and b.status <> 'banned' where m.id = $1`,
      [memberId],
    );
    return rows[0]?.name ?? 'Someone';
  },

  // ------------------------------------------------------------------------------------------- rooms
  /** The people behind some of my direct chats, as profile ids. Only chats I am in count, so nobody can be added by guessing. */
  async peersOfDirectChats(userId: string, conversationIds: string[]): Promise<string[]> {
    const { rows } = await db().query<{ user_id: string }>(
      `select distinct o.user_id from public.chat_members me
         join public.chat_conversations c on c.id = me.conversation_id and c.kind = 'direct'
         join public.chat_members o on o.conversation_id = c.id and o.user_id <> me.user_id
         join public.profiles p on p.id = o.user_id and p.disabled_at is null and p.role <> 'admin'
        where me.user_id = $1 and me.left_at is null and c.id = any($2::uuid[])`,
      [userId, conversationIds],
    );
    return rows.map((r) => r.user_id);
  },

  async createRoom(creator: string, name: string, memberUserIds: string[], code: string): Promise<{ id: string; messages: MessageView[] }> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ id: string }>(`insert into public.chat_conversations (kind, name, created_by, join_code) values ('group', $1, $2, $3) returning id`, [name, creator, code]);
      const id = rows[0]!.id;
      await c.query(`insert into public.chat_members (conversation_id, user_id, role) values ($1, $2, 'admin')`, [id, creator]);
      for (const u of memberUserIds) await c.query('insert into public.chat_members (conversation_id, user_id) values ($1, $2)', [id, u]);
      const creatorName = await nameIn(c, creator);
      return { id, messages: [await chatRepository.systemMessage(id, `${creatorName} created the room`, c)] };
    });
  },

  /** Adds people (profile ids) to a room. Returns who was added; a person already inside is skipped, one who left or was removed comes back with a fresh start. */
  async addMembers(conversationId: string, userIds: string[]): Promise<{ added: string[]; messages: MessageView[] }> {
    return inTransaction(async (c) => {
      await c.query('select 1 from public.chat_conversations where id = $1 for update', [conversationId]);
      const added: string[] = [];
      const messages: MessageView[] = [];
      for (const u of userIds) {
        const { rows } = await c.query<{ id: string; left_at: Date | null }>('select id, left_at from public.chat_members where conversation_id = $1 and user_id = $2', [conversationId, u]);
        const existing = rows[0];
        if (existing && !existing.left_at) continue;
        if (existing) await c.query('update public.chat_members set left_at = null, removed = false, role = \'member\', joined_at = clock_timestamp(), visible_from = clock_timestamp(), last_read_at = clock_timestamp() where id = $1', [existing.id]);
        else await c.query('insert into public.chat_members (conversation_id, user_id) values ($1, $2)', [conversationId, u]);
        added.push(u);
        messages.push(await chatRepository.systemMessage(conversationId, `${await nameIn(c, u)} was added`, c));
      }
      return { added, messages };
    });
  },

  async roomByCode(code: string): Promise<{ id: string; name: string; status: 'open' | 'closed'; memberCount: number } | null> {
    const { rows } = await db().query<{ id: string; name: string; status: 'open' | 'closed'; member_count: number }>(
      `select c.id, c.name, c.status, (select count(*)::int from public.chat_members m where m.conversation_id = c.id and m.left_at is null) as member_count
         from public.chat_conversations c where c.join_code = $1 and c.kind = 'group'`,
      [code],
    );
    const r = rows[0];
    return r ? { id: r.id, name: r.name, status: r.status, memberCount: r.member_count } : null;
  },

  async joinByCode(userId: string, code: string): Promise<{ result: 'joined' | 'already' | 'not_found' | 'closed' | 'removed'; id?: string; message?: MessageView }> {
    return inTransaction(async (c) => {
      const { rows } = await c.query<{ id: string; status: string }>(`select id, status from public.chat_conversations where join_code = $1 and kind = 'group' for update`, [code]);
      const conv = rows[0];
      if (!conv) return { result: 'not_found' as const };
      if (conv.status !== 'open') return { result: 'closed' as const };
      const m = await c.query<{ id: string; left_at: Date | null; removed: boolean }>('select id, left_at, removed from public.chat_members where conversation_id = $1 and user_id = $2', [conv.id, userId]);
      const existing = m.rows[0];
      if (existing && !existing.left_at) return { result: 'already' as const, id: conv.id };
      if (existing?.removed) return { result: 'removed' as const };
      if (existing) await c.query('update public.chat_members set left_at = null, role = \'member\', joined_at = clock_timestamp(), visible_from = clock_timestamp(), last_read_at = clock_timestamp() where id = $1', [existing.id]);
      else await c.query('insert into public.chat_members (conversation_id, user_id) values ($1, $2)', [conv.id, userId]);
      return { result: 'joined' as const, id: conv.id, message: await chatRepository.systemMessage(conv.id, `${await nameIn(c, userId)} joined with the invite link`, c) };
    });
  },

  /**
   * Takes a person out of a room: they left (`removed` false) or the admin removed them (true: the invite code no longer lets them back in).
   * If the last admin goes, the longest-standing member becomes admin; an empty room is closed.
   */
  async removeMember(conversationId: string, memberId: string, removed: boolean): Promise<{ message: MessageView | null; closed: boolean }> {
    return inTransaction(async (c) => {
      await c.query('select 1 from public.chat_conversations where id = $1 for update', [conversationId]);
      const { rows } = await c.query<{ user_id: string }>(
        'update public.chat_members set left_at = clock_timestamp(), removed = $3, role = \'member\' where id = $1 and conversation_id = $2 and left_at is null returning user_id', [memberId, conversationId, removed]);
      const gone = rows[0];
      if (!gone) return { message: null, closed: false };
      const left = await c.query<{ n: number }>('select count(*)::int as n from public.chat_members where conversation_id = $1 and left_at is null', [conversationId]);
      let closed = false;
      if ((left.rows[0]?.n ?? 0) === 0) {
        await c.query(`update public.chat_conversations set status = 'closed', join_code = null where id = $1`, [conversationId]);
        closed = true;
      } else {
        const admins = await c.query<{ n: number }>(`select count(*)::int as n from public.chat_members where conversation_id = $1 and left_at is null and role = 'admin'`, [conversationId]);
        if ((admins.rows[0]?.n ?? 0) === 0) {
          await c.query(`update public.chat_members set role = 'admin' where id = (select id from public.chat_members where conversation_id = $1 and left_at is null order by joined_at, id limit 1)`, [conversationId]);
        }
      }
      const who = await nameIn(c, gone.user_id);
      const msg = closed ? null : await chatRepository.systemMessage(conversationId, removed ? `${who} was removed` : `${who} left`, c);
      return { message: msg, closed };
    });
  },

  async rename(conversationId: string, name: string): Promise<void> {
    await db().query(`update public.chat_conversations set name = $2 where id = $1 and kind = 'group'`, [conversationId, name]);
  },

  /** Makes a new invite code (the old one stops working) or switches invites off. */
  async setInvite(conversationId: string, code: string | null): Promise<void> {
    await db().query(`update public.chat_conversations set join_code = $2 where id = $1 and kind = 'group' and status = 'open'`, [conversationId, code]);
  },

  // ------------------------------------------------------------------------------------------- reports
  /**
   * Files the report and, in the same transaction, copies the last messages next to it. One report per person per thing:
   * `duplicate` when they already reported this person or room. Returns `not_found` when the member is not in this chat.
   */
  async report(reporterUserId: string, conversationId: string, target: { type: 'user'; memberId: string } | { type: 'room' }, reason: ReportReason, details: string | null): Promise<'created' | 'duplicate' | 'not_found' | 'self'> {
    return inTransaction(async (c) => {
      const mine = await chatRepository.member(reporterUserId, conversationId, c);
      if (!mine) return 'not_found' as const;
      let targetType: 'chat_user' | 'chat_room';
      let targetId: string;
      if (target.type === 'room') {
        if (mine.conversationKind !== 'group') return 'not_found' as const;
        targetType = 'chat_room';
        targetId = conversationId;
      } else {
        const t = await c.query<{ user_id: string }>('select user_id from public.chat_members where id = $1 and conversation_id = $2', [target.memberId, conversationId]);
        if (!t.rows[0]) return 'not_found' as const;
        if (t.rows[0].user_id === reporterUserId) return 'self' as const;
        targetType = 'chat_user';
        targetId = t.rows[0].user_id;
      }
      const ins = await c.query<{ id: string }>(
        `insert into public.reports (target_type, target_id, reporter_id, reason, details) values ($1, $2, $3, $4, $5) on conflict do nothing returning id`,
        [targetType, targetId, reporterUserId, reason, details],
      );
      const reportId = ins.rows[0]?.id;
      if (!reportId) return 'duplicate' as const;

      const who = await c.query<{ id: string; name: string; email: string | null }>(
        `select m.id, coalesce(b.store_name, nullif(btrim(pr.full_name), ''), 'Quvex user') as name, pr.email::text as email
           from public.chat_members m join public.profiles pr on pr.id = m.user_id left join public.businesses b on b.owner_id = m.user_id and b.status <> 'banned' where m.conversation_id = $1`,
        [conversationId],
      );
      const names = new Map(who.rows.map((w) => [w.id, w.name]));
      const msgs = await c.query<{ created_at: Date; sender_member_id: string | null; kind: string; body: string; attachment: Attachment | null }>(
        `select created_at, sender_member_id, kind, body, attachment from public.chat_messages where conversation_id = $1 and created_at >= $2::timestamptz order by created_at desc, id desc limit $3`,
        [conversationId, mine.visibleFrom, EVIDENCE_MESSAGES],
      );
      const messages = msgs.rows.reverse().map((m) => ({ at: m.created_at.toISOString(), from: m.sender_member_id ? (names.get(m.sender_member_id) ?? 'Former member') : 'Quvex', memberId: m.sender_member_id, kind: m.kind, body: m.body, attachment: m.attachment?.title ?? null }));
      await c.query(
        `insert into public.chat_report_snapshots (report_id, conversation_id, conversation_kind, conversation_name, members, messages) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
        [reportId, conversationId, mine.conversationKind, mine.conversationName, JSON.stringify(who.rows.map((w) => ({ memberId: w.id, name: w.name, email: w.email }))), JSON.stringify(messages)],
      );
      return 'created' as const;
    });
  },

  /** What an admin reads next to a chat report. Null when the report is not about a chat. */
  async evidence(reportId: string): Promise<Evidence | null> {
    const { rows } = await db().query<{ conversation_kind: 'direct' | 'group'; conversation_name: string | null; members: Evidence['members']; messages: Evidence['messages']; created_at: Date }>(
      'select conversation_kind, conversation_name, members, messages, created_at from public.chat_report_snapshots where report_id = $1', [reportId]);
    const r = rows[0];
    return r ? { conversationKind: r.conversation_kind, conversationName: r.conversation_name, members: r.members, messages: r.messages, createdAt: r.created_at.toISOString() } : null;
  },

  // ------------------------------------------------------------------------------------------- items
  /** My business id (if any), for the catalogue. */
  async businessOf(userId: string): Promise<string | null> {
    const { rows } = await db().query<{ id: string }>(`select id from public.businesses where owner_id = $1 and status <> 'banned'`, [userId]);
    return rows[0]?.id ?? null;
  },

  async catalog(userId: string, kind: ItemType, search: string | undefined, limit: number): Promise<{ items: Attachment[]; counts: Record<ItemType, number> }> {
    const biz = await chatRepository.businessOf(userId);
    const owner = kind === 'roommate_post' ? userId : biz;
    const counts = { product: 0, lodge: 0, roommate_post: 0 } as Record<ItemType, number>;
    const count = async (type: ItemType) => {
      const key = type === 'roommate_post' ? userId : biz;
      if (!key) return 0;
      const { rows } = await db().query<{ n: number }>(`select count(*)::int as n from (${ITEM_SQL[type]}) t`, [key]);
      return rows[0]?.n ?? 0;
    };
    [counts.product, counts.lodge, counts.roommate_post] = await Promise.all([count('product'), count('lodge'), count('roommate_post')]);
    if (!owner) return { items: [], counts };
    const params: unknown[] = [owner];
    let filter = '';
    if (search) {
      params.push(`%${escapeLike(search.toLowerCase())}%`);
      filter = `where lower(t.title) like $2 escape '\\'`;
    }
    params.push(limit);
    const { rows } = await db().query<ItemRow>(`select * from (${ITEM_SQL[kind]}) t ${filter} order by t.ts desc limit $${params.length}`, params);
    return { items: rows.map(item), counts };
  },

  /** The item as a snapshot, only if it is mine and live: nobody can attach someone else's listing. */
  async ownedItem(userId: string, type: ItemType, id: string): Promise<Attachment | null> {
    const owner = type === 'roommate_post' ? userId : await chatRepository.businessOf(userId);
    if (!owner) return null;
    const { rows } = await db().query<ItemRow>(`select * from (${ITEM_SQL[type]}) t where t.id = $2`, [owner, id]);
    return rows[0] ? item(rows[0]) : null;
  },

  /** The full card behind an attachment: photos, facts and whether it can still be had. Live data, not the snapshot. */
  async itemDetail(type: ItemType, id: string): Promise<AttachmentDetail | null> {
    if (type === 'product') {
      const { rows } = await db().query<{ title: string; description: string | null; price_kobo: string; condition: string; cover_url: string | null; status: string; track: boolean; stock: number | null; owner: string; listed: boolean; photos: string[] }>(
        `select p.title, p.description, p.price_kobo::text, p.condition::text, p.cover_url, p.status::text, p.track_quantity as track, p.stock_quantity as stock, b.store_name as owner,
                public.product_is_listed(p.status, p.business_id) as listed,
                coalesce((select array_agg(x.url order by x.sort_order, x.created_at) from (select url, sort_order, created_at from public.product_media where product_id = p.id and kind = 'image' order by sort_order, created_at limit 8) x), '{}') as photos
           from public.products p join public.businesses b on b.id = p.business_id where p.id = $1`, [id]);
      const r = rows[0];
      if (!r) return null;
      const soldOut = r.status === 'sold_out' || (r.track && (r.stock ?? 0) <= 0);
      return {
        type, id, title: r.title, subtitle: null, priceKobo: num(r.price_kobo), priceNote: null, imageUrl: r.cover_url, href: hrefFor('product', id), description: plainText(r.description), photos: r.photos,
        facts: [{ label: 'Condition', value: r.condition[0]!.toUpperCase() + r.condition.slice(1) }, { label: 'Availability', value: soldOut ? 'Sold out' : 'In stock' }],
        available: r.listed && !soldOut, ownerName: r.owner,
      };
    }
    if (type === 'lodge') {
      const { rows } = await db().query<{ title: string; description: string; slug: string; status: string; rent: string; caution: string; agency: string; zone: string | null; campus: string | null; institution: string | null; room_type: string | null; cover_url: string | null; owner: string; photos: string[] }>(
        `select l.title, l.description, l.slug, l.status, l.annual_rent_kobo::text as rent, l.caution_fee_kobo::text as caution, l.agency_fee_kobo::text as agency, l.zone, l.campus, l.institution, l.room_type, l.cover_url, b.store_name as owner,
                coalesce((select array_agg(x.url order by x.sort_order, x.created_at) from (select url, sort_order, created_at from public.lodge_media where listing_id = l.id and kind = 'image' order by sort_order, created_at limit 8) x), '{}') as photos
           from public.lodge_listings l join public.businesses b on b.id = l.business_id where l.id = $1 and b.status <> 'banned'`, [id]);
      const r = rows[0];
      if (!r) return null;
      const place = [r.zone, r.campus, r.institution].filter(Boolean).join(', ');
      return {
        type, id, title: r.title, subtitle: place || null, priceKobo: num(r.rent), priceNote: 'per year', imageUrl: r.cover_url, href: hrefFor('lodge', r.slug), description: plainText(r.description), photos: r.photos,
        facts: [
          { label: 'Annual rent', value: kobo(r.rent) }, { label: 'Caution fee', value: kobo(r.caution) }, { label: 'Agency fee', value: kobo(r.agency) },
          ...(r.room_type ? [{ label: 'Room', value: r.room_type.replace(/_/g, ' ').replace(/^./, (ch) => ch.toUpperCase()) }] : []),
          ...(place ? [{ label: 'Location', value: place }] : []),
        ],
        available: r.status === 'active', ownerName: r.owner,
      };
    }
    const { rows } = await db().query<{ ref: string; status: string; apartment_area: string; house_notes: string; rent: string; move_in: string; preferred: string; cover_url: string | null; zone: string | null; owner: string; photos: string[] }>(
      `select r.ref, r.status, r.apartment_area, r.house_notes, r.rent_split_kobo::text as rent, r.move_in_date::text as move_in, r.preferred_gender as preferred, r.cover_url, loc.name as zone,
              coalesce(nullif(split_part(btrim(coalesce(pr.full_name, '')), ' ', 1), ''), 'A student') as owner,
              coalesce((select array_agg(x.url order by x.sort_order, x.created_at) from (select url, sort_order, created_at from public.roommate_media where post_id = r.id order by sort_order, created_at limit 8) x), '{}') as photos
         from public.roommate_posts r join public.profiles pr on pr.id = r.author_id left join public.locations loc on loc.id = r.zone_id where r.id = $1`, [id]);
    const r = rows[0];
    if (!r) return null;
    return {
      type, id, title: `Bedspace at ${r.apartment_area}`, subtitle: r.zone, priceKobo: num(r.rent), priceNote: 'your share', imageUrl: r.cover_url, href: hrefFor('roommate_post', r.ref), description: plainText(r.house_notes), photos: r.photos,
      facts: [{ label: 'Your share of the rent', value: kobo(r.rent) }, { label: 'Move in', value: r.move_in }, { label: 'Looking for', value: r.preferred === 'any' ? 'Any gender' : `${r.preferred[0]!.toUpperCase()}${r.preferred.slice(1)} roommate` }, ...(r.zone ? [{ label: 'Zone', value: r.zone }] : [])],
      available: r.status === 'active', ownerName: r.owner,
    };
  },

  /** The side panel of a chat: who this is, their store, and their 10 newest live items. */
  async profile(conversationId: string, memberId: string): Promise<PeerProfile | null> {
    const { rows } = await db().query<PersonRow & { user_id: string; business_id: string | null; bio: string | null; banner_url: string | null; kind: 'merchant' | 'lodge_agent' | 'student' | null; since: Date | null; store_name: string | null }>(
      `select ${PERSON_COLS}, m.user_id, b.id as business_id, b.bio, b.banner_url, b.kind::text as kind, b.created_at as since, b.store_name
         from public.chat_members m ${PERSON_JOINS} where m.id = $1 and m.conversation_id = $2`,
      [memberId, conversationId],
    );
    const r = rows[0];
    if (!r) return null;
    let recent: Attachment[];
    if (r.business_id) {
      const { rows: items } = await db().query<ItemRow>(
        `select * from (${ITEM_SQL.product} union all ${ITEM_SQL.lodge}) t order by t.ts desc limit 10`, [r.business_id]);
      recent = items.map(item);
    } else {
      const { rows: items } = await db().query<ItemRow>(`select * from (${ITEM_SQL.roommate_post}) t order by t.ts desc limit 10`, [r.user_id]);
      recent = items.map(item);
    }
    return {
      person: person(r), bio: r.bio, coverUrl: r.banner_url, kind: r.kind, joinedAt: iso(r.since),
      store: r.business_id && r.p_username ? { username: r.p_username, storeName: r.store_name ?? r.p_name } : null, recent,
    };
  },

  /** Takes a room down (admin action on a report). Nobody can write in it any more. */
  async closeRoom(conversationId: string, q: Q = db()): Promise<boolean> {
    const r = await q.query(`update public.chat_conversations set status = 'closed', join_code = null where id = $1 and kind = 'group' and status = 'open'`, [conversationId]);
    return (r.rowCount ?? 0) > 0;
  },
};

const kobo = (v: string): string => new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 0 }).format(Number(v) / 100);

async function nameIn(c: Q, userId: string): Promise<string> {
  const { rows } = await c.query<{ name: string }>(
    `select coalesce(b.store_name, nullif(split_part(btrim(coalesce(pr.full_name, '')), ' ', 1), ''), 'Someone') as name
       from public.profiles pr left join public.businesses b on b.owner_id = pr.id and b.status <> 'banned' where pr.id = $1`,
    [userId],
  );
  return rows[0]?.name ?? 'Someone';
}
