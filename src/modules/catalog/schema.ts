import { z } from 'zod';
import { SLUG_RE } from '../../lib/slug.js';
import { PRODUCT_CONDITIONS, PRODUCT_SORTS } from './types.js';

export const slugSchema = z.string().trim().toLowerCase().min(1).max(60).regex(SLUG_RE, 'Use lowercase letters, numbers and dashes');

export const subCategorySchema = z.object({
  id: z.uuid(),
  categoryId: z.uuid(),
  name: z.string(),
  slug: z.string(),
  sortOrder: z.number().int(),
  isActive: z.boolean(),
});

export const categorySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  icon: z.string().nullable(),
  imageUrl: z.string().nullable(),
  sortOrder: z.number().int(),
  isActive: z.boolean(),
  productCount: z.number().int(),
  subCategories: z.array(subCategorySchema),
});

export const categoriesResponse = z.object({ categories: z.array(categorySchema) });
export const categoryResponse = z.object({ category: categorySchema });
export const categorySlugParams = z.object({ slug: slugSchema });

export const conditionSchema = z.enum(PRODUCT_CONDITIONS);
export const sortSchema = z.enum(PRODUCT_SORTS);

const flag = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const csvConditions = z
  .string()
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(conditionSchema).max(PRODUCT_CONDITIONS.length));

/** Price filters are integer kobo. Free text search is capped so a huge string never reaches the database. */
export const productListQuery = z
  .object({
    category: slugSchema.optional(),
    sub: slugSchema.optional(),
    q: z.string().trim().max(80).optional(),
    minPrice: z.coerce.number().int().min(0).max(1_000_000_000_000).optional(),
    maxPrice: z.coerce.number().int().min(0).max(1_000_000_000_000).optional(),
    condition: csvConditions.optional(),
    inStock: flag.optional(),
    sort: sortSchema.default('new'),
    cursor: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .refine((v) => !v.sub || v.category, { message: 'sub needs a category', path: ['sub'] })
  .refine((v) => v.minPrice === undefined || v.maxPrice === undefined || v.minPrice <= v.maxPrice, {
    message: 'minPrice cannot be above maxPrice',
    path: ['minPrice'],
  });

export const productCardSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  priceKobo: z.number().int(),
  compareAtPriceKobo: z.number().int().nullable(),
  coverUrl: z.string().nullable(),
  condition: conditionSchema,
  inStock: z.boolean(),
  needsOptions: z.boolean(),
  seller: z.object({ username: z.string(), storeName: z.string(), logoUrl: z.string().nullable() }),
});

export const recentProductsResponse = z.object({ items: z.array(productCardSchema) });

export const productListResponse = z.object({ items: z.array(productCardSchema), nextCursor: z.string().nullable() });

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), requestId: z.string().optional() }),
});

export const productDetailResponse = z.object({
  product: z.object({
    id: z.uuid(), title: z.string(), description: z.string().nullable(), priceKobo: z.number().int(), compareAtPriceKobo: z.number().int().nullable(),
    condition: z.string(), sku: z.string().nullable(), tags: z.array(z.string()), coverUrl: z.string().nullable(),
    media: z.array(z.object({ id: z.uuid(), kind: z.enum(['image', 'video']), url: z.string() })),
    status: z.enum(['active', 'sold_out']), available: z.number().int().nullable(), lowStock: z.boolean(),
    category: z.object({ id: z.uuid(), name: z.string(), slug: z.string() }).nullable(),
    seller: z.object({
      username: z.string(), storeName: z.string(), logoUrl: z.string().nullable(), kind: z.enum(['merchant', 'lodge_agent', 'student']), badge: z.enum(['student', 'merchant', 'lodge_agent', 'alumni']).nullable(), active: z.boolean(),
      joinedAt: z.string(), productCount: z.number().int(), rating: z.object({ average: z.number(), count: z.number().int() }).nullable(),
    }),
    groups: z.array(z.object({
      id: z.uuid(), name: z.string(), required: z.boolean(),
      values: z.array(z.object({ id: z.uuid(), label: z.string(), priceAdjustmentKobo: z.number().int(), soldOut: z.boolean(), available: z.number().int().nullable() })),
    })),
  }),
});
