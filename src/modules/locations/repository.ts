import { db } from '../../providers/supabase/index.js';
import type { AdminLocation, LocationKind, LocationNode, ZoneChain } from './types.js';

interface Row {
  id: string;
  kind: LocationKind;
  parent_id: string | null;
  name: string;
  sort_order: number;
  is_active: boolean;
}

const node = (r: Row): LocationNode => ({ id: r.id, kind: r.kind, parentId: r.parent_id, name: r.name, sortOrder: r.sort_order });

export const locationsRepository = {
  /** Everything a student may pick: active, with every parent active too. One small query, cached by the route. */
  async listActive(): Promise<LocationNode[]> {
    const { rows } = await db().query<Row>('select id, kind, parent_id, name, sort_order, true as is_active from public.active_locations order by kind, sort_order, name');
    return rows.map(node);
  },

  async listAll(): Promise<AdminLocation[]> {
    const { rows } = await db().query<Row>('select id, kind, parent_id, name, sort_order, is_active from public.locations order by kind, sort_order, name');
    return rows.map((r) => ({ ...node(r), isActive: r.is_active }));
  },

  async get(id: string): Promise<AdminLocation | null> {
    const { rows } = await db().query<Row>('select id, kind, parent_id, name, sort_order, is_active from public.locations where id = $1', [id]);
    return rows[0] ? { ...node(rows[0]), isActive: rows[0].is_active } : null;
  },

  async create(input: { kind: LocationKind; parentId: string | null; name: string }): Promise<AdminLocation> {
    const { rows } = await db().query<Row>(
      `insert into public.locations (kind, parent_id, name, sort_order)
       values ($1, $2, btrim($3), coalesce((select max(sort_order) + 1 from public.locations where kind = $1 and parent_id is not distinct from $2), 0))
       returning id, kind, parent_id, name, sort_order, is_active`,
      [input.kind, input.parentId, input.name],
    );
    return { ...node(rows[0]!), isActive: rows[0]!.is_active };
  },

  async update(id: string, patch: { name?: string | undefined; isActive?: boolean | undefined; sortOrder?: number | undefined }): Promise<AdminLocation | null> {
    const { rows } = await db().query<Row>(
      `update public.locations set name = coalesce(btrim($2), name), is_active = coalesce($3, is_active), sort_order = coalesce($4, sort_order)
        where id = $1 returning id, kind, parent_id, name, sort_order, is_active`,
      [id, patch.name ?? null, patch.isActive ?? null, patch.sortOrder ?? null],
    );
    return rows[0] ? { ...node(rows[0]), isActive: rows[0].is_active } : null;
  },

  /** The names above one zone, only if the zone and everything above it is active. Null means it cannot be used. */
  async zoneChain(zoneId: string): Promise<ZoneChain | null> {
    const { rows } = await db().query<{ zone_id: string; zone: string; campus: string; institution: string; state: string }>(
      `select z.id as zone_id, z.name as zone, c.name as campus, i.name as institution, s.name as state
         from public.active_locations az
         join public.locations z on z.id = az.id and z.kind = 'zone'
         join public.locations c on c.id = z.parent_id
         join public.locations i on i.id = c.parent_id
         join public.locations s on s.id = i.parent_id
        where z.id = $1`,
      [zoneId],
    );
    const r = rows[0];
    return r ? { zoneId: r.zone_id, state: r.state, institution: r.institution, campus: r.campus, zone: r.zone } : null;
  },

  /** True when the location exists, is usable, and is one of the given kinds. */
  async usable(id: string, kinds: readonly LocationKind[]): Promise<boolean> {
    const { rows } = await db().query('select 1 from public.active_locations where id = $1 and kind = any($2::text[])', [id, kinds]);
    return rows.length > 0;
  },
};
