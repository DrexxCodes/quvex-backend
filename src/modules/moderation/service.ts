import { conflict, notFound } from '../../lib/errors.js';
import { decodeKeyset, encodeKeyset } from '../../lib/keyset.js';
import { moderationRepository as repo, type StatusMove } from './repository.js';
import type { Admin, BusinessStatus, TargetType } from './types.js';

const strip = <T extends { cursorText: string }>(r: T): Omit<T, 'cursorText'> => {
  const { cursorText: _c, ...rest } = r;
  return rest;
};
const next = (rows: Array<{ id: string; cursorText: string }>, hasMore: boolean) => {
  const last = rows.at(-1);
  return hasMore && last ? encodeKeyset({ t: last.cursorText, id: last.id }) : null;
};

export const moderationService = {
  async businesses(q: { status?: BusinessStatus | undefined; q?: string | undefined; limit: number; cursor?: string | undefined }) {
    const { rows, hasMore } = await repo.businesses({ status: q.status, search: q.q, limit: q.limit, cursor: q.cursor ? decodeKeyset(q.cursor) : null });
    return { items: rows.map(strip), nextCursor: next(rows, hasMore) };
  },

  async business(id: string) {
    const business = await repo.business(id);
    if (!business) throw notFound('Business not found');
    return { business, history: await repo.history(id) };
  },

  async move(id: string, move: StatusMove, admin: Admin) {
    const res = await repo.move(id, move, admin);
    if (res.ok) return { business: res.business };
    if (res.reason === 'not_found') throw notFound('Business not found');
    const why: Record<StatusMove['to'], string> = {
      active: `Only a store waiting for approval can be approved (this one is ${res.status}).`,
      suspended: 'A banned store cannot be suspended. Restore it first.',
      banned: 'This store is already banned.',
      restore: `Only a suspended or banned store can be restored (this one is ${res.status}).`,
    };
    throw conflict(why[move.to]);
  },

  async reports(q: { status: 'open' | 'dismissed' | 'actioned' | 'all'; targetType?: TargetType | undefined; limit: number; cursor?: string | undefined }) {
    const { rows, hasMore } = await repo.reports({ status: q.status, targetType: q.targetType, limit: q.limit, cursor: q.cursor ? decodeKeyset(q.cursor) : null });
    return { items: rows.map(strip), nextCursor: next(rows, hasMore) };
  },

  async handleReport(id: string, body: { action: 'dismiss' | 'takedown'; note?: string | undefined }, admin: Admin) {
    const res = await repo.handleReport(id, body.action, body.note?.trim() || null, admin);
    if (!res) throw conflict('This report was already handled, or does not exist.');
    return { ok: true as const, ...res };
  },

  async audit(q: { area?: string | undefined; entityType?: string | undefined; entityId?: string | undefined; actor?: string | undefined; from?: string | undefined; to?: string | undefined; q?: string | undefined; limit: number; cursor?: string | undefined }) {
    const { rows, hasMore } = await repo.audit({ ...q, search: q.q, cursor: q.cursor ? decodeKeyset(q.cursor) : null });
    return { items: rows.map(strip), nextCursor: next(rows, hasMore), areas: await repo.auditAreas() };
  },
};
