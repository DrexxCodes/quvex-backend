import { config } from '../../config/index.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { removeProductMedia } from '../../providers/supabase/storage.js';
import { locationsRepository } from '../locations/repository.js';
import { isOwnMediaUrl, objectPathFromUrl } from '../products/media-guard.js';
import { lodgesRepository } from '../lodges/repository.js';
import { settingsService } from '../settings/service.js';
import { roommatesRepository as repo } from './repository.js';
import { contactMessage, moveInError, TRANSITIONS } from './rules.js';
import type { BrowseQuery, ContactResult, MyRoommatePost, RoommateAction, RoommateInput, RoommatePost } from './types.js';

interface Actor {
  id: string;
  email: string;
}
interface Logger {
  warn: (obj: unknown, msg?: string) => void;
}

const MAX_LIVE_POSTS = 3;

function cleanup(urls: string[], log?: Logger) {
  if (!urls.length) return;
  void (async () => {
    try {
      const dead = await lodgesRepository.unreferencedUrls(urls);
      await removeProductMedia(dead.map((u) => objectPathFromUrl(u, config.SUPABASE_URL)).filter((p): p is string => p !== null));
    } catch (err) {
      log?.warn({ err }, 'could not remove unused roommate photos');
    }
  })();
}

async function validate(userId: string, i: RoommateInput) {
  const bad = moveInError(i.moveInDate);
  if (bad) throw badRequest(bad);
  if (!(await locationsRepository.usable(i.zoneId, ['zone']))) throw badRequest('Pick a lodge zone from the list.');
  const foreign = i.photos.filter((u) => !isOwnMediaUrl(u, config.SUPABASE_URL, userId));
  if (foreign.length) throw badRequest('Photos must be uploaded through Quvex', { urls: foreign });
}

export const roommatesService = {
  async browse(q: BrowseQuery) {
    const k = q.cursor ? decodeKeyset(q.cursor) : null;
    const { rows, hasMore } = await repo.browse(q, k);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...i }) => i), nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null };
  },

  async byRef(ref: string, viewerId: string | null): Promise<RoommatePost> {
    const p = await repo.byRef(ref, viewerId);
    if (!p) throw notFound('Post not found');
    return p;
  },

  /** Only a Verified Student can post, and only for an apartment that is already paid. Goes live at once, or waits for an admin when approvals are on. */
  async create(userId: string, input: RoommateInput): Promise<MyRoommatePost> {
    if ((await repo.badgeOf(userId)) !== 'student') throw forbidden('Roommate posts need a Verified Student badge. Verify your student ID first.');
    await validate(userId, input);
    if ((await repo.countLive(userId)) >= MAX_LIVE_POSTS) throw conflict(`You can have ${MAX_LIVE_POSTS} live posts at a time. Mark one as filled or remove it first.`);
    const s = await settingsService.getAll();
    return repo.create(userId, input, s.approvalRequiredRoommates ? 'pending_review' : 'active', s.roommateExpiryDays);
  },

  listMine: (userId: string) => repo.listMine(userId).then((items) => ({ items })),
  async getMine(userId: string, id: string): Promise<MyRoommatePost> {
    const p = await repo.getMine(userId, id);
    if (!p) throw notFound('Post not found');
    return p;
  },

  async update(userId: string, id: string, input: RoommateInput, log?: Logger): Promise<MyRoommatePost> {
    if ((await repo.badgeOf(userId)) !== 'student') throw forbidden('Roommate posts need a Verified Student badge.');
    await validate(userId, input);
    const s = await settingsService.getAll();
    const res = await repo.update(userId, id, input, s.approvalRequiredRoommates ? 'pending_review' : 'active', s.roommateExpiryDays);
    if (!res.ok) throw res.reason === 'locked' ? conflict('This post is closed. Post a new one instead.') : notFound('Post not found');
    cleanup(res.orphans, log);
    return res.post;
  },

  async act(userId: string, id: string, action: RoommateAction): Promise<MyRoommatePost> {
    const rule = TRANSITIONS[action];
    const s = await settingsService.getAll();
    if (!(await repo.act(userId, id, action, rule.from, rule.to, s.roommateExpiryDays))) {
      if (!(await repo.getMine(userId, id))) throw notFound('Post not found');
      throw conflict(`You cannot ${action} this post right now.`);
    }
    const after = await repo.getMine(userId, id);
    if (!after) throw notFound('Post not found');
    return after;
  },

  /** Phone and WhatsApp, for a signed-in student, with the message already written. The request is logged. */
  async contact(userId: string, ref: string): Promise<ContactResult> {
    const p = await repo.contactOf(ref);
    if (!p || p.status !== 'active') throw notFound('This post is not open any more.');
    if (p.authorId === userId) throw badRequest('This is your own post.');
    await repo.logContact('roommate', p.id, userId, false);
    return { phone: p.phone, whatsapp: p.whatsapp, message: contactMessage(p.ref, p.area) };
  },

  async report(userId: string, r: { targetType: string; targetId: string; reason: string; details: string | null }): Promise<void> {
    const out = await repo.report(userId, r);
    if (out === 'not_found') throw notFound('Nothing to report here.');
    if (out === 'duplicate') throw conflict('You already reported this.');
  },

  // ------------------------------------------------------------------------------------- admin
  async queue(status: Parameters<typeof repo.queue>[0], limit: number, cursor: string | undefined) {
    const k = cursor ? decodeKeyset(cursor) : null;
    const [{ rows, hasMore }, pending] = await Promise.all([repo.queue(status, limit, k), repo.pendingCount()]);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...i }) => i), nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null, pending };
  },

  async review(id: string) {
    const p = await repo.postForReview(id);
    if (!p) throw notFound('Post not found');
    return { post: p };
  },

  async decide(id: string, d: { kind: 'approve' } | { kind: 'reject'; reason: string }, actor: Actor) {
    const s = await settingsService.getAll();
    if (!(await repo.decide(id, d.kind === 'approve' ? { kind: 'approve', days: s.roommateExpiryDays } : d, actor))) {
      throw (await repo.postForReview(id)) ? conflict('This post is no longer waiting for review.') : notFound('Post not found');
    }
    return { ok: true as const };
  },

  expire: () => repo.expire(),
};
