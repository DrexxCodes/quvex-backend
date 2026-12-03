/**
 * Optional starter categories so a fresh install has something to browse. Safe to re-run: existing slugs are skipped.
 *   pnpm seed:catalogue --env=local
 *   pnpm seed:catalogue --env=prod        (asks no questions: only run it on a store that wants these)
 * Admins can rename, reorder, switch off or delete all of these from /admin/catalogue.
 */
import pg from 'pg';
import { loadEnvFile } from '../src/config/env.js';
import { pgSsl } from '../src/lib/pg-config.js';

const STARTERS: Array<{ name: string; slug: string; icon: string; subs: Array<[string, string]> }> = [
  { name: 'Phones & Tablets', slug: 'phones-and-tablets', icon: 'smartphone', subs: [['Android phones', 'android-phones'], ['iPhones', 'iphones'], ['Tablets', 'tablets'], ['Accessories', 'phone-accessories']] },
  { name: 'Computers & Laptops', slug: 'computers-and-laptops', icon: 'laptop', subs: [['Laptops', 'laptops'], ['Desktops', 'desktops'], ['Computer accessories', 'computer-accessories']] },
  { name: 'Fashion', slug: 'fashion', icon: 'shirt', subs: [['Men', 'men'], ['Women', 'women'], ['Shoes', 'shoes'], ['Bags', 'bags']] },
  { name: 'Home & Kitchen', slug: 'home-and-kitchen', icon: 'home', subs: [['Appliances', 'appliances'], ['Furniture', 'furniture'], ['Kitchenware', 'kitchenware']] },
  { name: 'Beauty & Health', slug: 'beauty-and-health', icon: 'sparkles', subs: [['Skincare', 'skincare'], ['Hair', 'hair'], ['Fragrance', 'fragrance']] },
  { name: 'Books & Stationery', slug: 'books-and-stationery', icon: 'book-open', subs: [['Textbooks', 'textbooks'], ['Stationery', 'stationery']] },
  { name: 'Food & Groceries', slug: 'food-and-groceries', icon: 'utensils', subs: [] },
  { name: 'Services', slug: 'services', icon: 'wrench', subs: [] },
];

const flags = new Map<string, string>();
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    flags.set(k!, v ?? '');
  }
}
const env = flags.get('env');
if (env !== 'local' && env !== 'prod') {
  console.error('usage: seed-catalogue --env=local|prod');
  process.exit(1);
}
loadEnvFile(env);
if (!process.env.DATABASE_URL) {
  console.error(`DATABASE_URL is not set for ${env}`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: pgSsl(process.env.DATABASE_URL ?? '') });
await client.connect();
try {
  await client.query('begin');
  let made = 0;
  for (const c of STARTERS) {
    const { rows } = await client.query<{ id: string }>(
      `insert into public.categories (name, slug, icon, sort_order)
       values ($1, $2, $3, (select coalesce(max(sort_order) + 1, 0) from public.categories))
       on conflict (slug) do nothing returning id`,
      [c.name, c.slug, c.icon],
    );
    if (!rows[0]) continue; // already there: leave the admin's edits and sub categories alone
    made++;
    for (const [i, [name, slug]] of c.subs.entries()) {
      await client.query('insert into public.sub_categories (category_id, name, slug, sort_order) values ($1, $2, $3, $4)', [rows[0].id, name, slug, i]);
    }
  }
  await client.query('commit');
  console.log(`added ${made} categories, skipped ${STARTERS.length - made} that already existed`);
} catch (err) {
  await client.query('rollback');
  throw err;
} finally {
  await client.end();
}
