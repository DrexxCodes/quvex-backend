import { AppError, badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { removeKycDocs, signKycDocs } from '../../providers/supabase/storage.js';
import { locationsRepository } from '../locations/repository.js';
import { settingsService } from '../settings/service.js';
import { verificationRepository as repo } from './repository.js';
import { ID_TYPES_BY_KIND } from './types.js';
import type { BadgeKind, IdType, MyVerification, QueueItem, ReviewDetail, SubmitInput, VerificationKind, VerificationStatus, VerificationSummary } from './types.js';

interface Actor {
  id: string;
  email: string;
}
interface Logger {
  warn: (obj: unknown, msg?: string) => void;
}

/** A photo path must be a file in the person's own folder of the private bucket. */
export function isOwnPhoto(userId: string, path: string | null | undefined): path is string {
  return typeof path === 'string' && path.startsWith(`${userId}/`) && !path.includes('..') && /^[0-9a-f-]{36}\/[\w.-]{1,100}\.(webp|jpe?g|png)$/i.test(path);
}

const covers = (badge: BadgeKind | null, kind: VerificationKind) => badge === kind || (kind === 'student' && badge === 'alumni');

export const verificationService = {
  async me(userId: string): Promise<MyVerification> {
    const [m, settings] = await Promise.all([repo.me(userId), settingsService.getAll()]);
    const eligibleKind: VerificationKind = m.business?.kind ?? 'student';
    const { docsLeft, ...rest } = m;
    return {
      ...rest,
      eligibleKind,
      requireKyc: settings.kycRequiredSellers,
      purgeDays: settings.kycPurgeDays,
      // a store is covered by its own badge; a person without a store by their personal one
      canApply: m.latest?.status !== 'pending' && !covers(m.business ? m.business.badge : m.badge, eligibleKind),
      canDeleteDocs: docsLeft > 0,
      canUpgradeAlumni: m.badge === 'student',
    };
  },

  async submit(userId: string, input: SubmitInput & { consent: true }): Promise<VerificationSummary> {
    const me = await this.me(userId);
    if (input.kind !== me.eligibleKind) throw badRequest(me.business ? `Your store is a ${me.business.kind.replace('_', ' ')}, so that is the badge you can apply for.` : 'Only the Verified Student badge is open to you. Open a store to apply for another.');
    if (!ID_TYPES_BY_KIND[input.kind].includes(input.idType as IdType)) throw badRequest('That document does not count for this badge.');
    if (!isOwnPhoto(userId, input.idPath) || !isOwnPhoto(userId, input.selfiePath) || (input.extraPath !== null && !isOwnPhoto(userId, input.extraPath))) throw badRequest('Photos must be uploaded through the app.');
    if (new Set([input.idPath, input.selfiePath, input.extraPath].filter(Boolean)).size !== [input.idPath, input.selfiePath, input.extraPath].filter(Boolean).length) throw badRequest('Each photo must be a different file.');
    if (input.kind === 'lodge_agent' && !input.details) throw unprocessable('DETAILS_REQUIRED', 'Tell us about your office or the caretaker of the lodges you manage.');
    if (input.kind === 'merchant' && !input.details && !input.extraPath) throw unprocessable('DETAILS_REQUIRED', 'Add your shop address or a CAC certificate.');
    if (me.latest?.status === 'pending') throw conflict('You already have a request waiting for review.');
    if (!me.canApply) throw conflict('You are already verified.');
    try {
      return await repo.create(userId, input);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('You already have a request waiting for review.');
      throw err;
    }
  },

  /** The person's own photos, from decided requests only. One click, then only the decision stays. */
  async deleteMyDocs(userId: string): Promise<{ deleted: number }> {
    return deleteDocs(await repo.docsOf(userId, null));
  },

  async upgradeAlumni(userId: string, locationId: string): Promise<MyVerification> {
    if (!(await locationsRepository.usable(locationId, ['hub', 'state', 'campus']))) throw badRequest('Pick a city hub, a state or a campus.');
    if (!(await repo.upgradeAlumni(userId, locationId))) throw conflict('Only a Verified Student can switch to Alumni / NYSC.');
    return this.me(userId);
  },

  // ------------------------------------------------------------------------------------- admin
  async queue(status: VerificationStatus, limit: number, cursor: string | undefined) {
    const k = cursor ? decodeKeyset(cursor) : null;
    const [{ rows, hasMore }, counts] = await Promise.all([repo.queue(status, limit, k), repo.counts()]);
    const last = rows.at(-1);
    return {
      items: rows.map(({ cursorValue: _c, ...i }): QueueItem => i),
      nextCursor: hasMore && last ? encodeKeyset({ t: last.cursorValue, id: last.id }) : null,
      counts,
    };
  },

  async review(id: string, log?: Logger): Promise<ReviewDetail> {
    const d = await repo.detail(id);
    if (!d) throw notFound('Verification not found');
    const paths = [d.row.id_path, d.row.selfie_path, d.row.extra_path];
    let urls: Array<string | null> = [null, null, null];
    if (!d.row.docs_deleted_at) {
      try {
        const wanted = paths.filter((p): p is string => Boolean(p));
        const signed = await signKycDocs(wanted);
        const map = new Map(wanted.map((p, i) => [p, signed[i] ?? null]));
        urls = paths.map((p) => (p ? (map.get(p) ?? null) : null));
      } catch (err) {
        log?.warn({ err }, 'could not sign kyc photos');
        throw new AppError(502, 'STORAGE_ERROR', 'Could not open the photos. Please try again.');
      }
    }
    return {
      ...d.item, idType: d.row.id_type, details: d.row.details, consentAt: d.row.consent_at.toISOString(), rejectionReason: d.row.rejection_reason, docsDeleted: d.row.docs_deleted_at !== null,
      purgeAt: d.row.purge_at ? d.row.purge_at.toISOString() : null, phone: d.phone, business: d.business, earlier: d.earlier, idUrl: urls[0] ?? null, selfieUrl: urls[1] ?? null, extraUrl: urls[2] ?? null,
    };
  },

  async decide(id: string, approve: boolean, admin: Actor, reason: string | null) {
    const settings = await settingsService.getAll();
    const r = await repo.decide(id, approve, admin, reason, settings.kycPurgeDays);
    if (r === 'noop') throw (await repo.detail(id)) ? conflict('This request was already decided. Reload to see the result.') : notFound('Verification not found');
    return { ok: true as const, status: r };
  },

  async adminDeleteDocs(id: string): Promise<{ deleted: number }> {
    const found = await repo.docsOf(null, id);
    if (!found.length) throw conflict('Photos can be deleted once a request is decided, and only if they are still stored.');
    return deleteDocs(found);
  },

  /** Job: photos past their purge date are deleted, one request at a time so a storage error never blocks the rest. */
  async purgeDue(limit = 50, log?: Logger): Promise<number> {
    let n = 0;
    for (const d of await repo.dueForPurge(limit)) {
      try {
        n += (await deleteDocs([d])).deleted;
      } catch (err) {
        log?.warn({ err, id: d.id }, 'kyc purge failed, will retry');
      }
    }
    return n;
  },
};

async function deleteDocs(list: Array<{ id: string; paths: string[] }>): Promise<{ deleted: number }> {
  let deleted = 0;
  for (const d of list) {
    await removeKycDocs(d.paths);
    if (await repo.markDeleted(d.id)) deleted += 1;
  }
  return { deleted };
}
