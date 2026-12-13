import { createHash } from 'node:crypto';
import type { CollectionReference, Firestore, Query, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { firestore } from '../../providers/firestore/index.js';
import { PushError } from '../../providers/fcm/index.js';
import type { Role } from '../auth/types.js';

/**
 * Push devices live in Firestore, one document per browser or phone that has notifications switched on.
 * Turning notifications off (or signing out) deletes the document, so the collection is exactly "who can be pushed right now".
 *
 *   pushDevices/{sha256(token)}   token, userId, email, role ("buyer" | "seller" | "admin"), isStaff, platform, userAgent, updatedAt
 *
 * The document id is the hash of the token: one token is one document, and it moves to the next person when a shared phone changes hands.
 * `isStaff` is true for an active admin who holds at least one scope (a super admin holds all of them): "users with an admin privilege".
 * Role and staff status are refreshed every time the app registers the device (each app start while notifications are on).
 */
export const DEVICES_COLLECTION = 'pushDevices';

export type DeviceRole = 'buyer' | 'seller' | 'admin';
export type AudienceGroup = 'buyers' | 'sellers' | 'staff' | 'all';

export interface DeviceOwner {
  userId: string;
  email: string;
  role: DeviceRole;
  isStaff: boolean;
  /** The login session this device registered from. Signing that session out removes the device too. */
  sessionId?: string | null;
}

export const deviceRole = (role: Role): DeviceRole => (role === 'user' ? 'buyer' : role);

export const deviceId = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Who may be reached by a group send. Mirrors the SQL filters in broadcast.repository.ts. */
export const groupFilter = (group: AudienceGroup): { field: string; value: string | boolean } | null =>
  group === 'buyers' ? { field: 'role', value: 'buyer' } : group === 'sellers' ? { field: 'role', value: 'seller' } : group === 'staff' ? { field: 'isStaff', value: true } : null;

const BATCH = 500;

/** A person keeps at most this many devices with notifications on. Adding one more removes the one used longest ago. */
export const MAX_DEVICES = 5;

const millis = (v: unknown): number => (v instanceof Date ? v.getTime() : typeof v === 'object' && v !== null && 'toMillis' in v ? (v as { toMillis: () => number }).toMillis() : 0);

export interface DeviceView {
  id: string;
  platform: string;
  userAgent: string | null;
  role: string;
  isStaff: boolean;
  /** Last time this device registered (every app start while notifications are on). */
  lastSeenAt: string | null;
  /** The last 6 characters of the token, enough to tell two devices apart. */
  tokenTail: string;
  /** The login session it came from, when known. */
  sessionId: string | null;
}

function collection(db: Firestore | null = firestore()): CollectionReference {
  if (!db) throw new PushError('Push is not configured', false);
  return db.collection(DEVICES_COLLECTION);
}

export const deviceStore = {
  /** Adds or refreshes this device. */
  async register(owner: DeviceOwner, token: string, platform: string, userAgent: string | null, col: CollectionReference = collection()): Promise<void> {
    await col.doc(deviceId(token)).set({
      token,
      userId: owner.userId,
      email: owner.email.toLowerCase(),
      role: owner.role,
      isStaff: owner.isStaff,
      platform,
      userAgent: userAgent?.slice(0, 300) ?? null,
      ...(owner.sessionId ? { sessionId: owner.sessionId } : {}),
      updatedAt: new Date(),
    });
  },

  /**
   * Keeps the newest `max` devices of one person and deletes the rest ("oldest" = registered longest ago; a device that opens the app is refreshed,
   * so the phone used every day is never the one dropped). Meant to run AFTER the response, not while the person waits. One count read in the
   * common case; the documents are only fetched when the person is over the limit. Returns how many were removed.
   */
  async pruneOldest(userId: string, max = MAX_DEVICES, col: CollectionReference = collection()): Promise<number> {
    const mine = col.where('userId', '==', userId);
    if ((await mine.count().get()).data().count <= max) return 0;
    const snap = await mine.select('updatedAt').get();
    const drop = snap.docs.sort((a, b) => millis(a.get('updatedAt')) - millis(b.get('updatedAt'))).slice(0, Math.max(0, snap.size - max));
    await Promise.all(drop.map((d) => d.ref.delete()));
    return drop.length;
  },

  /** For the admin Users page. */
  async listOf(userId: string, col: CollectionReference = collection()): Promise<DeviceView[]> {
    const snap = await col.where('userId', '==', userId).limit(20).get();
    return snap.docs
      .map((d) => ({
        id: d.id,
        platform: (d.get('platform') as string | undefined) ?? 'web',
        userAgent: (d.get('userAgent') as string | null | undefined) ?? null,
        role: (d.get('role') as string | undefined) ?? 'buyer',
        isStaff: d.get('isStaff') === true,
        ms: millis(d.get('updatedAt')),
        tokenTail: String(d.get('token') ?? '').slice(-6),
        sessionId: (d.get('sessionId') as string | undefined) ?? null,
      }))
      .sort((a, b) => b.ms - a.ms)
      .map(({ ms, ...v }) => ({ ...v, lastSeenAt: ms ? new Date(ms).toISOString() : null }));
  },

  /** Removes one device of this person by its id. Someone else's id matches nothing. Returns true when a device was removed. */
  async revoke(userId: string, id: string, col: CollectionReference = collection()): Promise<boolean> {
    const ref = col.doc(id);
    const snap = await ref.get();
    if (!snap.exists || snap.get('userId') !== userId) return false;
    await ref.delete();
    return true;
  },

  /** Removes the devices that registered from one login session (that session was signed out). */
  async removeBySession(userId: string, sessionId: string, col: CollectionReference = collection()): Promise<number> {
    const snap = await col.where('userId', '==', userId).where('sessionId', '==', sessionId).select().get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
    return snap.size;
  },

  /** Removes every device of this person except the ones listed (the ones kept). Returns how many were removed. */
  async removeAllExcept(userId: string, keepIds: string[], col: CollectionReference = collection()): Promise<number> {
    const snap = await col.where('userId', '==', userId).select().get();
    const drop = snap.docs.filter((d) => !keepIds.includes(d.id));
    await Promise.all(drop.map((d) => d.ref.delete()));
    return drop.length;
  },

  /** Every device of one person (their account was switched off). */
  async removeAllOf(userId: string, col: CollectionReference = collection()): Promise<number> {
    const snap = await col.where('userId', '==', userId).select().get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
    return snap.size;
  },

  /** Notifications switched off on this device. Only the owner's own record is removed. */
  async remove(userId: string, token: string, col: CollectionReference = collection()): Promise<void> {
    const ref = col.doc(deviceId(token));
    const snap = await ref.get();
    if (snap.exists && snap.get('userId') === userId) await ref.delete();
  },

  /** The devices of one person (at most 20). */
  async tokensOf(userId: string, col: CollectionReference = collection()): Promise<string[]> {
    const snap = await col.where('userId', '==', userId).select('token').limit(20).get();
    return snap.docs.map((d) => d.get('token') as string);
  },

  /** Tokens FCM said are gone for good. */
  async removeTokens(tokens: string[], db: Firestore | null = firestore()): Promise<void> {
    if (!tokens.length) return;
    const col = collection(db);
    for (let i = 0; i < tokens.length; i += BATCH) {
      const batch = db!.batch();
      for (const t of tokens.slice(i, i + BATCH)) batch.delete(col.doc(deviceId(t)));
      await batch.commit();
    }
  },

  /** Every device of a group, 500 tokens at a time, read once each. */
  async eachBatch(group: AudienceGroup, fn: (tokens: string[]) => Promise<void>, col: CollectionReference = collection()): Promise<number> {
    const filter = groupFilter(group);
    let total = 0;
    let after: QueryDocumentSnapshot | undefined;
    for (;;) {
      let q: Query = filter ? col.where(filter.field, '==', filter.value) : col;
      q = q.orderBy('__name__').select('token').limit(BATCH);
      if (after) q = q.startAfter(after);
      const snap = await q.get();
      if (snap.empty) return total;
      total += snap.size;
      await fn(snap.docs.map((d) => d.get('token') as string));
      if (snap.size < BATCH) return total;
      after = snap.docs.at(-1);
    }
  },

  /** How many devices each group has, for the admin page. Count queries: one read per 1000 matches, not one per document. */
  async counts(col: CollectionReference = collection()): Promise<{ total: number; buyers: number; sellers: number; staff: number }> {
    const n = async (group: AudienceGroup) => {
      const f = groupFilter(group);
      const q = f ? col.where(f.field, '==', f.value) : col;
      return (await q.count().get()).data().count;
    };
    const [total, buyers, sellers, staff] = await Promise.all([n('all'), n('buyers'), n('sellers'), n('staff')]);
    return { total, buyers, sellers, staff };
  },
};
