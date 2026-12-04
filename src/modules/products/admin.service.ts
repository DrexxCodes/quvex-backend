import { conflict, notFound } from '../../lib/errors.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { adminProductsRepository as repo } from './admin.repository.js';
import type { QueueItem, ReviewBusiness } from './admin.repository.js';
import { productsRepository } from './repository.js';
import type { SellerProduct } from './types.js';

export interface QueuePage {
  items: QueueItem[];
  nextCursor: string | null;
  total: number;
}

const STALE = 'This product is no longer waiting for review. Another admin may have decided it, or the seller withdrew it.';

export const adminProductsService = {
  async queue(query: { limit: number; cursor?: string | undefined; q?: string | undefined }): Promise<QueuePage> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    const [{ rows, hasMore }, total] = await Promise.all([repo.listPending(query.limit, cursor, query.q), repo.countPending()]);
    const last = rows.at(-1);
    return {
      items: rows.map(({ cursorValue: _c, ...item }) => item),
      nextCursor: hasMore && last ? encodeCursor({ v: last.cursorValue, id: last.id }) : null,
      total,
    };
  },

  async detail(id: string): Promise<{ product: SellerProduct; business: ReviewBusiness }> {
    const [product, business] = await Promise.all([productsRepository.getAny(id), repo.businessOf(id)]);
    if (!product || !business) throw notFound('Product not found');
    return { product, business };
  },

  async approve(id: string, actor: { id: string; email: string }) {
    const res = await repo.decide(id, { kind: 'approve' }, actor);
    if (!res.ok) throw await this.whyNotDecided(id);
    return res;
  },

  async reject(id: string, reason: string, actor: { id: string; email: string }) {
    const res = await repo.decide(id, { kind: 'reject', reason }, actor);
    if (!res.ok) throw await this.whyNotDecided(id);
    return res;
  },

  async whyNotDecided(id: string) {
    return (await productsRepository.getAny(id)) ? conflict(STALE) : notFound('Product not found');
  },
};
