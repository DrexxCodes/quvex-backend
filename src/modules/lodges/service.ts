import { randomBytes } from 'node:crypto';
import { config } from '../../config/index.js';
import { orderTotals } from '../../lib/fees.js';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { isUniqueViolation } from '../../lib/sql.js';
import { removeProductMedia } from '../../providers/supabase/storage.js';
import { isOwnMediaUrl, objectPathFromUrl } from '../products/media-guard.js';
import type { SellerContext } from '../products/types.js';
import { locationsRepository } from '../locations/repository.js';
import { roommatesRepository } from '../roommates/repository.js';
import { settingsService } from '../settings/service.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { lodgesRepository as repo } from './repository.js';
import type { WriteResult } from './repository.js';
import { contactMessageFor, lodgeSlug, publishIssues, publishTarget, startsNewPeriod, TRANSITIONS, UNTITLED_LODGE } from './rules.js';
import { LIVE_LODGE_STATUSES } from './types.js';
import type { BrowseQuery, LodgeAction, LodgeDetail, LodgeInput, LodgePage, SellerLodge, SellerLodgePage } from './types.js';

interface Logger {
  warn: (obj: unknown, msg?: string) => void;
}

const summary = (issues: Array<{ message: string }>) => issues.map((i) => i.message).join('. ');
const storedTitle = (t: string) => (t.trim().length >= 3 ? t.trim() : UNTITLED_LODGE);
const newTail = () => randomBytes(4).toString('hex').slice(0, 6);

/** A chosen zone fills the place names from the managed hierarchy, so a lodge never says something the admin's list does not. */
async function applyZone(input: LodgeInput): Promise<LodgeInput> {
  if (!input.zoneId) return input;
  const chain = await locationsRepository.zoneChain(input.zoneId);
  if (!chain) throw badRequest('Pick a lodge zone from the list. That one is not available.');
  return { ...input, state: chain.state, institution: chain.institution, campus: chain.campus, zone: chain.zone };
}

/** Photos and the video must be files the agent uploaded into their own folder of the product-media bucket. */
function assertOwnMedia(ctx: SellerContext, input: LodgeInput) {
  const bad = input.media.map((m) => m.url).filter((u) => !isOwnMediaUrl(u, config.SUPABASE_URL, ctx.userId));
  if (bad.length) throw badRequest('Photos and videos must be uploaded through Quvex', { urls: bad });
}

const readinessOf = (i: LodgeInput) => publishIssues({ ...i, imageCount: i.media.filter((m) => m.kind === 'image').length });

/** Unused files are removed after the response. A failure only leaves a stray file behind. */
function cleanup(urls: string[], log?: Logger) {
  if (!urls.length) return;
  void (async () => {
    try {
      const dead = await repo.unreferencedUrls(urls);
      await removeProductMedia(dead.map((u) => objectPathFromUrl(u, config.SUPABASE_URL)).filter((p): p is string => p !== null));
    } catch (err) {
      log?.warn({ err }, 'could not remove unused lodge media');
    }
  })();
}

function unwrap(r: WriteResult, log?: Logger): SellerLodge {
  if (!r.ok) throw notFound('Lodge not found');
  cleanup(r.orphans, log);
  return r.lodge;
}

export const lodgesService = {
  // ------------------------------------------------------------------------------------- seller
  async list(ctx: SellerContext, q: { status?: SellerLodge['status'] | undefined; q?: string | undefined; limit: number; cursor?: string | undefined }): Promise<SellerLodgePage> {
    let cursor: { v: string; id: string } | null = null;
    if (q.cursor) {
      const c = decodeCursor(q.cursor, 'new');
      cursor = { v: c.v, id: c.id };
    }
    const [{ rows, hasMore }, counts] = await Promise.all([repo.list(ctx.businessId, q, cursor), repo.counts(ctx.businessId)]);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...i }) => i), nextCursor: hasMore && last ? encodeCursor({ s: 'new', v: last.cursorValue, id: last.id }) : null, counts };
  },

  async get(ctx: SellerContext, id: string): Promise<SellerLodge> {
    const lodge = await repo.get(ctx.businessId, id);
    if (!lodge) throw notFound('Lodge not found');
    return lodge;
  },

  async create(ctx: SellerContext, raw: LodgeInput, log?: Logger): Promise<SellerLodge> {
    const input = await applyZone(raw);
    assertOwnMedia(ctx, input);
    const title = storedTitle(input.title);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await repo.create(ctx.businessId, input, title, lodgeSlug(title, newTail()));
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    log?.warn({}, 'lodge slug kept clashing');
    throw conflict('Could not create the lodge. Please try again.');
  },

  async update(ctx: SellerContext, id: string, raw: LodgeInput, log?: Logger): Promise<SellerLodge> {
    const input = await applyZone(raw);
    assertOwnMedia(ctx, input);
    const result = await repo.update(ctx.businessId, id, input, storedTitle(input.title), (current) => {
      if (current.status === 'archived') throw conflict('This lodge is archived. Restore it before editing.');
      if (LIVE_LODGE_STATUSES.includes(current.status)) {
        const issues = readinessOf(input);
        if (issues.length) throw unprocessable('PUBLISH_INCOMPLETE', `This lodge is live, so it still needs: ${summary(issues)}`, issues);
      }
    });
    return unwrap(result, log);
  },

  async changeStatus(ctx: SellerContext, id: string, action: LodgeAction): Promise<SellerLodge> {
    const lodge = await this.get(ctx, id);
    const rule = TRANSITIONS[action];
    if (!rule.from.includes(lodge.status)) throw conflict(`You cannot ${action.replace('_', ' ')} a lodge that is ${lodge.status.replace('_', ' ')}`);

    const settings = await settingsService.getAll();
    let to = rule.to;
    if (action === 'publish' || action === 'renew' || action === 'relist') {
      await this.assertPublishable(ctx, lodge);
      if (action === 'relist' && lodge.escrow) throw conflict('A student has paid for this lodge, so it cannot be listed again unless that payment is refunded.');
      if (action === 'publish') to = publishTarget(lodge.status, settings.approvalRequiredLodges);
    }
    if (action === 'mark_rented' && lodge.escrow) throw conflict('This lodge is already rented through Quvex.');

    const newPeriod = startsNewPeriod(lodge.status, lodge.expiresAt ? new Date(lodge.expiresAt) : null);
    if (!(await repo.setStatus(ctx.businessId, id, lodge.status, to, { newPeriod, days: settings.listingExpiryDays }))) throw conflict('This lodge changed while you were working. Reload and try again.');
    return this.get(ctx, id);
  },

  /** Store status and completeness checks that every publish, renew and relist must pass. */
  async assertPublishable(ctx: SellerContext, lodge: SellerLodge): Promise<void> {
    const gate = await repo.getBusinessGate(ctx.businessId);
    if (!gate || gate.status === 'banned') throw forbidden('This business has been banned');
    if (gate.status === 'pending') throw new AppError(403, 'PUBLISH_BLOCKED', 'Your store is awaiting approval. You can save drafts now and publish once an admin approves you.');
    if (gate.blockPublishing) throw new AppError(403, 'PUBLISH_BLOCKED', 'Publishing is turned off for your store while it is suspended.');
    if (lodge.publishIssues.length) throw unprocessable('PUBLISH_INCOMPLETE', `Finish these first: ${summary(lodge.publishIssues)}`, lodge.publishIssues);
  },

  async remove(ctx: SellerContext, id: string, log?: Logger): Promise<void> {
    const lodge = await this.get(ctx, id);
    if (lodge.status !== 'draft' && lodge.status !== 'rejected') throw conflict('Only drafts can be deleted. Archive this lodge instead.');
    const urls = await repo.remove(ctx.businessId, id, ['draft', 'rejected']);
    if (urls === null) throw conflict('This lodge changed while you were working. Reload and try again.');
    cleanup(urls, log);
  },

  // ------------------------------------------------------------------------------------- public
  async browse(q: BrowseQuery): Promise<LodgePage> {
    const cursor = q.cursor ? decodeCursor(q.cursor, q.sort) : null;
    const { rows, hasMore } = await repo.browse(q, cursor);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...i }) => i), nextCursor: hasMore && last ? encodeCursor({ s: q.sort, v: last.cursorValue, id: last.id }) : null };
  },

  async detail(slug: string, viewerId: string | null): Promise<LodgeDetail> {
    const settings = await settingsService.getAll();
    const found = await repo.detail(slug, viewerId, settings.reservationMinutes);
    if (!found) throw notFound('Lodge not found');
    const t = orderTotals(found.lodge.totalKobo, found.feeMode, settings.feePercentBps, settings.feeFlatKobo);
    return { ...found.lodge, quote: { subtotalKobo: t.subtotalKobo, serviceFeeKobo: t.serviceFeeKobo, totalKobo: t.totalKobo }, autoReleaseDays: settings.lodgeAutoReleaseDays };
  },

  /**
   * The agent's phone and WhatsApp, after the student ticked the agreement (the digital inspection slip): the lodge was found through Quvex and the
   * agency fee shown is understood. Signed-in only, logged, and only for a lodge that is still open.
   */
  async contact(userId: string, lodgeId: string) {
    const c = await repo.contactInfo(lodgeId);
    if (!c || c.status !== 'active') throw notFound('This lodge is not open any more.');
    if (c.ownerId === userId) throw badRequest('This is your own lodge.');
    await roommatesRepository.logContact('lodge', lodgeId, userId, true);
    return { phone: c.phone, whatsapp: c.whatsapp, message: contactMessageFor(c.title, c.slug) };
  },

  // ------------------------------------------------------------------------------------- admin review
  async queue(q: { limit: number; cursor?: string | undefined }) {
    let cursor: { t: string; id: string } | null = null;
    if (q.cursor) {
      const c = decodeCursor(q.cursor, 'new');
      cursor = { t: c.v, id: c.id };
    }
    const [{ rows, hasMore }, total] = await Promise.all([repo.listPending(q.limit, cursor), repo.countPending()]);
    const last = rows.at(-1);
    return { items: rows.map(({ cursorValue: _c, ...i }) => i), nextCursor: hasMore && last ? encodeCursor({ s: 'new', v: last.cursorValue, id: last.id }) : null, total };
  },

  async review(id: string) {
    const [lodge, business] = await Promise.all([repo.getAny(id), repo.businessOf(id)]);
    if (!lodge || !business) throw notFound('Lodge not found');
    return { lodge, business };
  },

  async decide(id: string, decision: { kind: 'approve' } | { kind: 'reject'; reason: string }, actor: { id: string; email: string }) {
    const settings = await settingsService.getAll();
    const res = await repo.decide(id, decision.kind === 'approve' ? { kind: 'approve', days: settings.listingExpiryDays } : decision, actor);
    if (!res.ok) throw (await repo.getAny(id)) ? conflict('This lodge is no longer waiting for review. Another admin may have decided it.') : notFound('Lodge not found');
    return res;
  },

};
