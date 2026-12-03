import { z } from 'zod';
import { categorySchema, slugSchema, subCategorySchema } from './schema.js';

const name = z.string().trim().min(2).max(60);
const icon = z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,40}$/, 'Pick an icon from the list');
const imageUrl = z.url().max(500);

export const createCategoryBody = z.object({
  name,
  slug: slugSchema.optional(),
  description: z.string().trim().max(300).nullish(),
  icon: icon.nullish(),
  imageUrl: imageUrl.nullish(),
  isActive: z.boolean().default(true),
});

export const updateCategoryBody = z
  .object({
    name: name.optional(),
    slug: slugSchema.optional(),
    description: z.string().trim().max(300).nullable().optional(),
    icon: icon.nullable().optional(),
    imageUrl: imageUrl.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const createSubCategoryBody = z.object({ name, slug: slugSchema.optional(), isActive: z.boolean().default(true) });

export const updateSubCategoryBody = z
  .object({ name: name.optional(), slug: slugSchema.optional(), isActive: z.boolean().optional() })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const idParams = z.object({ id: z.uuid() });

/** The full new order. Every id must exist (and, for sub categories, belong to the category in the URL). */
export const reorderBody = z.object({ ids: z.array(z.uuid()).min(1).max(300) }).refine((v) => new Set(v.ids).size === v.ids.length, 'Duplicate ids');

export const adminCategoriesResponse = z.object({ categories: z.array(categorySchema) });
export const adminCategoryResponse = z.object({ category: categorySchema });
export const adminSubCategoryResponse = z.object({ subCategory: subCategorySchema });
export const okResponse = z.object({ ok: z.literal(true) });
export const recountResponse = z.object({ corrected: z.number().int() });
