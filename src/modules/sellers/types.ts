import type { SellerBrief } from '../catalog/detail.js';

/** A storefront header: what a shopper may know about a seller. No phone or email (contact buttons are a later stage). */
export interface SellerProfile extends SellerBrief {
  /** The store's id, so a shopper can report it. */
  id: string;
  bannerUrl: string | null;
  bio: string | null;
  /** Units sold across all of the seller's products. */
  soldCount: number;
}
