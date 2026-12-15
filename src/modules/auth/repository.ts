import { db } from '../../providers/supabase/index.js';
import { ALL_SCOPES } from '../iam/scopes.js';
import type { AuthContext, Business, BusinessKind, OnboardInput, Profile, Role } from './types.js';
import type { BusinessStatus } from './types.js';

interface ContextRow {
  user_id: string;
  email: string;
  role: Role;
  business_id: string | null;
  business_status: BusinessStatus | null;
  is_super: boolean | null;
  member_active: boolean | null;
  scopes: string[] | null;
  disabled_at: Date | null;
}

const BUSINESS_COLUMNS = `id, owner_id, store_name, username::text as username, kind, status, status_reason, suspended_until, block_publishing,
  logo_url, banner_url, bio, contact_phone, contact_email::text as contact_email, whatsapp, pickup_address, created_at`;

interface BusinessRow {
  id: string;
  owner_id: string;
  store_name: string;
  username: string;
  kind: BusinessKind;
  status: BusinessStatus;
  status_reason: string | null;
  suspended_until: Date | null;
  block_publishing: boolean;
  logo_url: string | null;
  banner_url: string | null;
  bio: string | null;
  contact_phone: string;
  contact_email: string | null;
  whatsapp: string | null;
  pickup_address: string | null;
  created_at: Date;
}

const toBusiness = (r: BusinessRow): Business => ({
  id: r.id,
  ownerId: r.owner_id,
  storeName: r.store_name,
  username: r.username,
  kind: r.kind,
  status: r.status,
  statusReason: r.status_reason,
  suspendedUntil: r.suspended_until ? r.suspended_until.toISOString() : null,
  blockPublishing: r.block_publishing,
  logoUrl: r.logo_url,
  bannerUrl: r.banner_url,
  bio: r.bio,
  contactPhone: r.contact_phone,
  contactEmail: r.contact_email,
  whatsapp: r.whatsapp,
  pickupAddress: r.pickup_address,
  createdAt: r.created_at.toISOString(),
});

export const authRepository = {
  /** One round trip: role plus business status for the guard. */
  async loadContext(userId: string): Promise<AuthContext | null> {
    const { rows } = await db().query<ContextRow>(
      `select p.id as user_id, p.email::text as email, p.role, p.disabled_at, b.id as business_id, b.status as business_status,
              m.is_super, m.active as member_active,
              case when p.role = 'admin' then (select coalesce(array_agg(s.scope order by s.scope), '{}') from public.admin_scopes s where s.user_id = p.id) end as scopes
         from public.profiles p
         left join public.businesses b on b.owner_id = p.id
         left join public.admin_members m on m.user_id = p.id
        where p.id = $1`,
      [userId],
    );
    const r = rows[0];
    if (!r) return null;
    // an admin switched this account off: from the next request on, they are a guest
    if (r.disabled_at) return null;
    const ctx: AuthContext = {
      userId: r.user_id,
      email: r.email,
      role: r.role,
      business: r.business_id && r.business_status ? { id: r.business_id, status: r.business_status } : null,
    };
    if (r.role === 'admin') {
      const isSuper = r.is_super === true;
      const active = r.member_active !== false && r.member_active !== null;
      // Every request reads this fresh, so switching a scope off (or an admin off) applies on their very next call.
      ctx.admin = { isSuper, active, scopes: !active ? [] : isSuper ? [...ALL_SCOPES] : (r.scopes ?? []) };
    }
    return ctx;
  },

  async getProfile(userId: string): Promise<Profile | null> {
    const { rows } = await db().query<{ id: string; email: string; full_name: string | null; phone: string | null; role: Role }>(
      'select id, email::text as email, full_name, phone, role from public.profiles where id = $1',
      [userId],
    );
    const r = rows[0];
    return r ? { id: r.id, email: r.email, fullName: r.full_name, phone: r.phone, role: r.role } : null;
  },

  async updateProfile(userId: string, patch: { fullName?: string | undefined; phone?: string | null | undefined }): Promise<Profile | null> {
    await db().query(
      `update public.profiles
          set full_name = case when $2::boolean then $3 else full_name end,
              phone     = case when $4::boolean then $5 else phone end
        where id = $1`,
      [userId, patch.fullName !== undefined, patch.fullName ?? null, patch.phone !== undefined, patch.phone ?? null],
    );
    return this.getProfile(userId);
  },

  async getBusinessByOwner(userId: string): Promise<Business | null> {
    const { rows } = await db().query<BusinessRow>(`select ${BUSINESS_COLUMNS} from public.businesses where owner_id = $1`, [userId]);
    return rows[0] ? toBusiness(rows[0]) : null;
  },

  async updateBusinessMedia(userId: string, patch: { logoUrl?: string | null | undefined; bannerUrl?: string | null | undefined; pickupAddress?: string | null | undefined }): Promise<Business | null> {
    const { rows } = await db().query<BusinessRow>(
      `update public.businesses
          set logo_url   = case when $2::boolean then $3 else logo_url end,
              banner_url = case when $4::boolean then $5 else banner_url end,
              pickup_address = case when $6::boolean then $7 else pickup_address end
        where owner_id = $1
        returning ${BUSINESS_COLUMNS}`,
      [userId, patch.logoUrl !== undefined, patch.logoUrl ?? null, patch.bannerUrl !== undefined, patch.bannerUrl ?? null, patch.pickupAddress !== undefined, patch.pickupAddress ?? null],
    );
    return rows[0] ? toBusiness(rows[0]) : null;
  },

  async usernameTaken(username: string): Promise<boolean> {
    const { rowCount } = await db().query('select 1 from public.businesses where username = $1', [username]);
    return (rowCount ?? 0) > 0;
  },

  /**
   * Creates the business and promotes the profile to `seller` in one transaction.
   * Returns a reason string instead of a business when it cannot proceed.
   */
  async createBusiness(
    userId: string,
    input: OnboardInput,
    kycRequired = true,
  ): Promise<{ ok: true; business: Business } | { ok: false; reason: 'not_found' | 'admin' | 'has_business' | 'username_taken' }> {
    const client = await db().connect();
    try {
      await client.query('begin');
      const { rows: p } = await client.query<{ role: Role; badge: string | null }>('select role, badge from public.profiles where id = $1 for update', [userId]);
      const profile = p[0];
      if (!profile) {
        await client.query('rollback');
        return { ok: false, reason: 'not_found' };
      }
      if (profile.role === 'admin') {
        await client.query('rollback');
        return { ok: false, reason: 'admin' };
      }
      const existing = await client.query('select 1 from public.businesses where owner_id = $1', [userId]);
      if ((existing.rowCount ?? 0) > 0) {
        await client.query('rollback');
        return { ok: false, reason: 'has_business' };
      }

      // With KYC on a new store waits for approval, unless the owner already holds the matching badge (a Verified Student opening a student store).
      const held = input.kind === 'student' && (profile.badge === 'student' || profile.badge === 'alumni') ? profile.badge : null;
      const status = !kycRequired || held ? 'active' : 'pending';
      let row: BusinessRow | undefined;
      try {
        const res = await client.query<BusinessRow>(
          `insert into public.businesses
             (owner_id, store_name, username, kind, bio, contact_phone, contact_email, whatsapp, logo_url, status, badge)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::public.business_status, $11)
           returning ${BUSINESS_COLUMNS}`,
          [userId, input.storeName, input.username, input.kind, input.bio ?? null, input.contactPhone, input.contactEmail ?? null, input.whatsapp ?? null, input.logoUrl ?? null, status, held],
        );
        row = res.rows[0];
      } catch (err) {
        await client.query('rollback');
        if ((err as { code?: string; constraint?: string }).code === '23505') return { ok: false, reason: 'username_taken' };
        throw err;
      }

      await client.query(`update public.profiles set role = 'seller' where id = $1`, [userId]);
      await client.query('commit');
      return { ok: true, business: toBusiness(row!) };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
