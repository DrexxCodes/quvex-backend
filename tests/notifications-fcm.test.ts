/** Push and admin messages: the Firestore device store (against an in-memory fake), FCM error handling, links, request schemas. No network, no database. */
import { describe, expect, it } from 'vitest';
import { deviceId, deviceRole, deviceStore, groupFilter } from '../src/modules/notifications/devices.js';
import { absoluteLink, isSafeLink } from '../src/lib/link.js';
import { isDeadToken, push, PushError, setupHint } from '../src/providers/fcm/index.js';
import { sendBody } from '../src/modules/notifications/schema.js';
import { isStaff, ownerOf } from '../src/modules/notifications/service.js';
import type { AuthContext } from '../src/modules/auth/types.js';

// ---- a tiny in-memory stand-in for the parts of Firestore the store uses
type Doc = Record<string, unknown>;
function fakeCollection() {
  const docs = new Map<string, Doc>();
  const snapOf = (id: string) => ({ id, exists: docs.has(id), get: (f: string) => docs.get(id)?.[f], ref: { delete: async () => void docs.delete(id) } });
  const query = (filters: Array<[string, unknown]>, after?: string, max = Infinity): Record<string, unknown> => {
    const ids = () => [...docs.entries()].filter(([, d]) => filters.every(([f, v]) => d[f] === v)).map(([id]) => id).sort();
    const snap = (list: string[]) => ({ docs: list.map(snapOf), size: list.length, empty: list.length === 0 });
    return {
      where: (f: string, _op: string, v: unknown) => query([...filters, [f, v]], after, max),
      orderBy: () => query(filters, after, max),
      select: () => query(filters, after, max),
      limit: (n: number) => query(filters, after, n),
      startAfter: (s: { id: string }) => query(filters, s.id, max),
      count: () => ({ get: async () => ({ data: () => ({ count: ids().length }) }) }),
      get: async () => snap(ids().filter((i) => after === undefined || i > after).slice(0, max)),
    };
  };
  return {
    docs,
    doc: (id: string) => ({ get: async () => snapOf(id), set: async (d: Doc) => void docs.set(id, d), delete: async () => void docs.delete(id) }),
    ...(query([]) as { where: unknown; orderBy: unknown; count: unknown }),
  } as unknown as { docs: Map<string, Doc> };
}
const T = (n: number | string) => `token-${n}-`.padEnd(40, 'x');
const buyer = { userId: 'u1', email: 'Buyer@Example.com', role: 'buyer' as const, isStaff: false };

describe('device store (Firestore)', () => {
  it('stores token, lower-case email, role and staff flag under the hash of the token', async () => {
    const col = fakeCollection();
    await deviceStore.register(buyer, T(1), 'web', 'UA', col as never);
    const doc = col.docs.get(deviceId(T(1)))!;
    expect(doc).toMatchObject({ token: T(1), userId: 'u1', email: 'buyer@example.com', role: 'buyer', isStaff: false, platform: 'web' });
    expect(deviceId(T(1))).toMatch(/^[0-9a-f]{64}$/);
  });
  it('moves a token to the next person and refreshes the role', async () => {
    const col = fakeCollection();
    await deviceStore.register(buyer, T(1), 'web', null, col as never);
    await deviceStore.register({ userId: 'u2', email: 's@x.com', role: 'seller', isStaff: false }, T(1), 'web', null, col as never);
    expect(col.docs.size).toBe(1);
    expect(col.docs.get(deviceId(T(1)))).toMatchObject({ userId: 'u2', role: 'seller' });
  });
  it('turning notifications off deletes the record, but only for its owner', async () => {
    const col = fakeCollection();
    await deviceStore.register(buyer, T(1), 'web', null, col as never);
    await deviceStore.remove('someone-else', T(1), col as never);
    expect(col.docs.size).toBe(1);
    await deviceStore.remove('u1', T(1), col as never);
    expect(col.docs.size).toBe(0);
    await deviceStore.remove('u1', T(2), col as never); // unknown token: nothing happens
  });
  it("finds one person's devices", async () => {
    const col = fakeCollection();
    await deviceStore.register(buyer, T(1), 'web', null, col as never);
    await deviceStore.register(buyer, T(2), 'web', null, col as never);
    await deviceStore.register({ ...buyer, userId: 'u9' }, T(3), 'web', null, col as never);
    expect((await deviceStore.tokensOf('u1', col as never)).sort()).toEqual([T(1), T(2)]);
  });
  it('walks a group in pages of 500 and reads each device once', async () => {
    const col = fakeCollection();
    for (let i = 0; i < 1100; i++) await deviceStore.register({ userId: `b${i}`, email: `b${i}@x.com`, role: 'buyer', isStaff: false }, T(i), 'web', null, col as never);
    for (let i = 0; i < 30; i++) await deviceStore.register({ userId: `s${i}`, email: `s${i}@x.com`, role: 'seller', isStaff: false }, T(`s${i}`), 'web', null, col as never);
    await deviceStore.register({ userId: 'a1', email: 'a@x.com', role: 'admin', isStaff: true }, T('a'), 'web', null, col as never);
    const sizes: number[] = [];
    const seen = new Set<string>();
    const total = await deviceStore.eachBatch('buyers', async (t) => { sizes.push(t.length); t.forEach((x) => seen.add(x)); }, col as never);
    expect(total).toBe(1100);
    expect(sizes).toEqual([500, 500, 100]);
    expect(seen.size).toBe(1100);
    expect(await deviceStore.eachBatch('sellers', async () => undefined, col as never)).toBe(30);
    expect(await deviceStore.eachBatch('staff', async () => undefined, col as never)).toBe(1);
    expect(await deviceStore.eachBatch('all', async () => undefined, col as never)).toBe(1131);
  });
  it('maps the app role and the group filters', () => {
    expect(deviceRole('user')).toBe('buyer');
    expect(deviceRole('seller')).toBe('seller');
    expect(deviceRole('admin')).toBe('admin');
    expect(groupFilter('buyers')).toEqual({ field: 'role', value: 'buyer' });
    expect(groupFilter('staff')).toEqual({ field: 'isStaff', value: true });
    expect(groupFilter('all')).toBeNull();
  });
});

describe('at most 5 devices per person', () => {
  const at = (userId: string, token: string, minutesAgo: number) => ({ token, userId, email: 'a@x.com', role: 'buyer', isStaff: false, platform: 'web', userAgent: 'UA', updatedAt: new Date(Date.now() - minutesAgo * 60_000) });
  it('does nothing up to 5, and removes only the least recently used beyond that', async () => {
    const col = fakeCollection();
    for (let i = 0; i < 5; i++) col.docs.set(deviceId(T(i)), at('u1', T(i), 100 - i)); // T(0) is the oldest
    expect(await deviceStore.pruneOldest('u1', 5, col as never)).toBe(0);
    await deviceStore.register(buyer, T('new'), 'web', null, col as never);
    expect(await deviceStore.pruneOldest('u1', 5, col as never)).toBe(1);
    expect(col.docs.has(deviceId(T(0)))).toBe(false);
    expect(col.docs.has(deviceId(T('new')))).toBe(true);
    expect([...col.docs.values()].filter((d) => d.userId === 'u1')).toHaveLength(5);
  });
  it('never touches other people, and drops several if someone is far over', async () => {
    const col = fakeCollection();
    for (let i = 0; i < 8; i++) col.docs.set(deviceId(T(i)), at('u1', T(i), 100 - i));
    col.docs.set(deviceId(T('o')), at('u2', T('o'), 500));
    expect(await deviceStore.pruneOldest('u1', 5, col as never)).toBe(3);
    expect(col.docs.has(deviceId(T('o')))).toBe(true);
    expect([...col.docs.values()].filter((d) => d.userId === 'u1').map((d) => d.token).sort()).toEqual([T(3), T(4), T(5), T(6), T(7)]);
  });
  it('lists a person devices newest first without the full token, and can remove them all', async () => {
    const col = fakeCollection();
    col.docs.set(deviceId(T(1)), at('u1', T(1), 50));
    col.docs.set(deviceId(T(2)), at('u1', T(2), 5));
    col.docs.set(deviceId(T('o')), at('u2', T('o'), 1));
    const list = await deviceStore.listOf('u1', col as never);
    expect(list.map((d) => d.tokenTail)).toEqual([T(2).slice(-6), T(1).slice(-6)]);
    expect(JSON.stringify(list)).not.toContain(T(1));
    expect(await deviceStore.removeAllOf('u1', col as never)).toBe(2);
    expect(col.docs.size).toBe(1);
  });
});

describe('who counts as staff', () => {
  const ctx = (over: Partial<AuthContext>): AuthContext => ({ userId: 'x', email: 'x@x.com', role: 'admin', business: null, ...over });
  it('needs an active admin with at least one scope, or a super admin', () => {
    expect(isStaff(ctx({ admin: { isSuper: false, active: true, scopes: ['reports.view'] } }))).toBe(true);
    expect(isStaff(ctx({ admin: { isSuper: true, active: true, scopes: [] } }))).toBe(true);
    expect(isStaff(ctx({ admin: { isSuper: false, active: true, scopes: [] } }))).toBe(false);
    expect(isStaff(ctx({ admin: { isSuper: false, active: false, scopes: ['reports.view'] } }))).toBe(false);
    expect(isStaff(ctx({ role: 'seller' }))).toBe(false);
    expect(ownerOf(ctx({ role: 'user' }))).toMatchObject({ role: 'buyer', isStaff: false });
  });
});

describe('FCM errors', () => {
  const msg = { title: 'T', body: 'B', link: '/orders/1' };
  it('only a gone token is deleted; a rejected message or a wrong project never deletes devices', async () => {
    expect(isDeadToken('messaging/registration-token-not-registered')).toBe(true);
    expect(isDeadToken('messaging/invalid-registration-token')).toBe(true);
    expect(isDeadToken('messaging/invalid-argument')).toBe(false);
    expect(isDeadToken('messaging/mismatched-credential')).toBe(false);
  });
  it('a project or credential mismatch is a permanent failure that names the cause', async () => {
    const err = await push.send(['t'.repeat(30)], msg, { multicast: async (t) => t.map(() => ({ success: false, errorCode: 'messaging/mismatched-credential' })) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PushError);
    expect((err as PushError).transient).toBe(false);
    expect((err as PushError).message).toContain('messaging/mismatched-credential');
    expect(setupHint('messaging/third-party-auth-error')).toMatch(/VAPID/);
  });
  it('still retries outages, and a partly delivered send is a success', async () => {
    await expect(push.send(['t'.repeat(30)], msg, { multicast: async (t) => t.map(() => ({ success: false, errorCode: 'messaging/server-unavailable' })) })).rejects.toMatchObject({ transient: true });
    const out = await push.send(['a'.repeat(30), 'b'.repeat(30)], msg, { multicast: async () => [{ success: true }, { success: false, errorCode: 'messaging/mismatched-credential' }] });
    expect(out).toEqual({ sent: 1, dead: [] });
  });
  it('sends the full address in data.link and no fcmOptions', async () => {
    let seen: Record<string, unknown> = {};
    await push.send(['t'.repeat(30)], { ...msg, link: 'https://example.com/promo' }, { multicast: async (t, m) => { seen = m as never; return t.map(() => ({ success: true })); } });
    expect((seen.data as Record<string, string>).link).toBe('https://example.com/promo');
    expect(JSON.stringify(seen)).not.toContain('fcmOptions');
    await push.send(['t'.repeat(30)], { title: 'T', body: 'B' }, { multicast: async (t, m) => { seen = m as never; return t.map(() => ({ success: true })); } });
    expect((seen.data as Record<string, string>).link).toMatch(/\/notifications$/);
  });
});

describe('links', () => {
  it('allows app paths and plain https addresses only', () => {
    for (const ok of ['/', '/orders/abc', '/dashboard/wallet', 'https://example.com', 'https://shop.example.com/a?b=1#c']) expect(isSafeLink(ok), ok).toBe(true);
    for (const bad of ['', 'orders', '//evil.com', '/\\evil.com', 'http://example.com', 'javascript:alert(1)', 'data:text/html,hi', 'https://user:pw@example.com', 'https://localhost', 'https://a.com/ x', `/${'a'.repeat(300)}`]) expect(isSafeLink(bad), bad).toBe(false);
  });
  it('puts the site address in front of app paths only', () => {
    expect(absoluteLink('/orders', 'https://quvex.app/')).toBe('https://quvex.app/orders');
    expect(absoluteLink('https://x.com/a', 'https://quvex.app')).toBe('https://x.com/a');
    expect(absoluteLink(null, 'https://quvex.app')).toBeUndefined();
  });
});

describe('admin message request', () => {
  const ok = { target: { type: 'group', group: 'sellers' }, title: 'Hello', body: 'World' };
  it('accepts a person by email or one of the four groups', () => {
    expect(sendBody.parse({ ...ok }).inApp).toBe(true);
    expect(sendBody.parse({ ...ok, target: { type: 'user', email: ' Ada@X.com ' } }).target).toEqual({ type: 'user', email: 'ada@x.com' });
    for (const g of ['buyers', 'sellers', 'staff', 'all']) expect(sendBody.safeParse({ ...ok, target: { type: 'group', group: g } }).success).toBe(true);
  });
  it('refuses unknown groups, empty text, extra fields and unsafe links', () => {
    expect(sendBody.safeParse({ ...ok, target: { type: 'group', group: 'admins' } }).success).toBe(false);
    expect(sendBody.safeParse({ ...ok, title: '  ' }).success).toBe(false);
    expect(sendBody.safeParse({ ...ok, body: 'x'.repeat(501) }).success).toBe(false);
    expect(sendBody.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(sendBody.safeParse({ ...ok, link: 'javascript:alert(1)' }).success).toBe(false);
    expect(sendBody.safeParse({ ...ok, link: '/orders' }).success).toBe(true);
    expect(sendBody.safeParse({ ...ok, link: 'https://example.com/x' }).success).toBe(true);
  });
});
