import { notFound } from '../../lib/errors.js';
import { catalogService } from '../catalog/service.js';
import type { ProductPage, ProductSort } from '../catalog/types.js';
import { sellersRepository } from './repository.js';
import type { SellerProfile } from './types.js';

export const sellersService = {
  async profile(username: string): Promise<SellerProfile> {
    const seller = await sellersRepository.getPublic(username);
    if (!seller) throw notFound('Store not found');
    return seller;
  },

  /** One page of the store's listed products. Same visibility, sorting and keyset cursor as the site wide browse. */
  async products(username: string, q: { q?: string | undefined; sort: ProductSort; cursor?: string | undefined; limit: number }): Promise<ProductPage> {
    await this.profile(username); // an unknown or banned store is a 404, not an empty grid
    return catalogService.listProducts({ ...q, seller: username });
  },
};
