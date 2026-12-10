/** Unit tests for Stage 10: sender addresses, SES error classification, push token handling, retry schedule, mail links, request schemas. No database. */
import { describe, expect, it } from 'vitest';

process.env.SECRET_ENCRYPTION_KEY = 'a-very-long-passphrase-for-tests-1234567890';
process.env.APP_URL = 'http://localhost:3000';
const ID = '11111111-1111-4111-8111-111111111111';

describe('senderFor', () => {
  it('sends as the store, on the platform domain', async () => {
    const { senderFor } = await import('../src/providers/ses/index.js');
    expect(senderFor("Ada's Wares", 'quvex.com')).toMatchObject({ address: 'ada-s-wares@quvex.com', display: "Ada's Wares via Quvex" });
    expect(senderFor(undefined, 'quvex.com')).toMatchObject({ address: 'quvex@quvex.com', display: 'Quvex' });
  });
  it('never lets a store pose as a trusted mailbox or break the header', async () => {
    const { senderFor } = await import('../src/providers/ses/index.js');
    expect(senderFor('Postmaster', 'quvex.com').address).toBe('postmaster-store@quvex.com');
    expect(senderFor('Admin', 'quvex.com').address).toBe('admin-store@quvex.com');
    expect(senderFor('Quvex', 'quvex.com').address).toBe('quvex-store@quvex.com');
    const h = senderFor('Evil"\r\nBcc: x@y.com <z>', 'quvex.com').header;
    expect(h).not.toMatch(/[\r\n]/);
    expect(h.match(/"/g)).toHaveLength(2);
    expect(senderFor('!!!', 'quvex.com').address).toBe('quvex@quvex.com');
  });
});

describe('SES error classification', () => {
  it('retries throttling, outages and dropped connections; never a rejected message', async () => {
    const { isTransientSesError } = await import('../src/providers/ses/index.js');
    expect(isTransientSesError({ name: 'TooManyRequestsException', $metadata: { httpStatusCode: 429 } })).toBe(true);
    expect(isTransientSesError({ name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } })).toBe(true);
    expect(isTransientSesError(new Error('socket hang up'))).toBe(true);
    expect(isTransientSesError({ name: 'MessageRejected', $metadata: { httpStatusCode: 400 } })).toBe(false);
    expect(isTransientSesError({ name: 'BadRequestException', $metadata: { httpStatusCode: 400 } })).toBe(false);
    expect(isTransientSesError({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })).toBe(false);
  });
  it('only previews in local and sends nothing', async () => {
    const { mailer } = await import('../src/providers/ses/index.js');
    const logs: string[] = [];
    await mailer.send({ to: 'a@b.com', subject: 'Hi', text: 'There' }, { info: (_o, m) => void logs.push(m) });
    expect(logs[0]).toContain('not sent');
  });
});

describe('push', () => {
  const tokens = ['t1', 't2', 't3'];
  const msg = { title: 'Order shipped', body: 'On its way', link: '/orders/1', tag: 'order_shipped' };
  it('counts delivered devices and returns dead tokens to delete', async () => {
    const { push } = await import('../src/providers/fcm/index.js');
    const out = await push.send(tokens, msg, { multicast: async () => [{ success: true }, { success: false, errorCode: 'messaging/registration-token-not-registered' }, { success: false, errorCode: 'messaging/invalid-registration-token' }] });
    expect(out).toEqual({ sent: 1, dead: ['t2', 't3'] });
  });
  it('is a transient error when nothing arrived and a failure may pass', async () => {
    const { push, PushError } = await import('../src/providers/fcm/index.js');
    await expect(push.send(tokens, msg, { multicast: async () => tokens.map(() => ({ success: false, errorCode: 'messaging/internal-error' })) })).rejects.toMatchObject({ transient: true });
    await expect(push.send(tokens, msg, { multicast: async () => { throw new Error('network'); } })).rejects.toBeInstanceOf(PushError);
  });
  it('is not an error when every token was dead', async () => {
    const { push } = await import('../src/providers/fcm/index.js');
    const out = await push.send(['t1'], msg, { multicast: async () => [{ success: false, errorCode: 'messaging/registration-token-not-registered' }] });
    expect(out).toEqual({ sent: 0, dead: ['t1'] });
  });
  it('sends in chunks of 500', async () => {
    const { push } = await import('../src/providers/fcm/index.js');
    const sizes: number[] = [];
    await push.send(Array.from({ length: 1100 }, (_, i) => `t${i}`), msg, { multicast: async (t) => { sizes.push(t.length); return t.map(() => ({ success: true })); } });
    expect(sizes).toEqual([500, 500, 100]);
  });
  it('says plainly when Firebase is not configured, and sends nothing for no tokens', async () => {
    const { push } = await import('../src/providers/fcm/index.js');
    await expect(push.send(tokens, msg, null)).rejects.toThrow(/not configured/);
    expect(await push.send([], msg, { multicast: async () => [] })).toEqual({ sent: 0, dead: [] });
  });
});

describe('retry schedule', () => {
  it('waits 1m, 5m, 15m, 1h, 3h and gives up on the sixth failure', async () => {
    const { settle, BACKOFF_SECONDS, MAX_ATTEMPTS } = await import('../src/modules/notifications/service.js');
    expect(BACKOFF_SECONDS).toEqual([60, 300, 900, 3600, 10_800]);
    expect(MAX_ATTEMPTS).toBe(6);
    const fail = { status: 'retry' as const, transient: true, error: 'x' };
    expect(settle(fail, 0)).toMatchObject({ status: 'failed', retryInSeconds: 60 });
    expect(settle(fail, 4)).toMatchObject({ retryInSeconds: 10_800 });
    expect(settle(fail, 5)).toEqual({ status: 'failed', error: 'x' });
  });
  it('fails a permanent error at once and passes sent and skipped through', async () => {
    const { settle } = await import('../src/modules/notifications/service.js');
    expect(settle({ status: 'retry', transient: false, error: 'bad address' }, 0)).toEqual({ status: 'failed', error: 'bad address' });
    expect(settle({ status: 'sent' }, 2)).toEqual({ status: 'sent' });
    expect(settle({ status: 'skipped', note: 'no devices' }, 0)).toEqual({ status: 'skipped', error: 'no devices' });
  });
});

describe('mail content', () => {
  const row = (over: Record<string, unknown> = {}) => ({ id: ID, userId: null, kind: 'order_shipped', title: 'On <its> way', body: 'Body & more', link: null, data: {}, toEmail: 'a@b.com', emailDue: true, pushDue: false, emailAttempts: 0, pushAttempts: 0, ...over });
  it('gives a guest their signed tracking link and an account holder the app path', async () => {
    const { linkFor } = await import('../src/modules/notifications/templates.js');
    const guest = linkFor(row({ data: { checkoutId: ID, audience: 'buyer' } }));
    expect(guest).toMatch(new RegExp(`^http://localhost:3000/track/${ID}\\?token=.+`));
    expect(linkFor(row({ userId: 'u1', link: '/orders/1' }))).toBe('http://localhost:3000/orders/1');
    expect(linkFor(row({ data: { checkoutId: ID, audience: 'seller' } }))).toBeNull();
  });
  it('escapes the title and body in HTML and keeps plain text readable', async () => {
    const { renderEmail } = await import('../src/modules/notifications/templates.js');
    const m = renderEmail(row({ link: '/x' }));
    expect(m.html).toContain('On &lt;its&gt; way');
    expect(m.html).toContain('Body &amp; more');
    expect(m.html).not.toContain('<its>');
    expect(m.text).toContain('Body & more');
    expect(m.text).toContain('http://localhost:3000/x');
  });
  it('sends buyer mail as the store and everything else as Quvex', async () => {
    const { storeFor } = await import('../src/modules/notifications/templates.js');
    expect(storeFor({ data: { audience: 'buyer', storeName: 'Ada Wares' } })).toBe('Ada Wares');
    expect(storeFor({ data: { audience: 'seller', storeName: 'Ada Wares' } })).toBeUndefined();
    expect(storeFor({ data: {} })).toBeUndefined();
  });
});

describe('request schemas', () => {
  it('reads either some notifications or all, never both or neither', async () => {
    const { readBody } = await import('../src/modules/notifications/schema.js');
    expect(readBody.safeParse({ all: true }).success).toBe(true);
    expect(readBody.safeParse({ ids: [ID] }).success).toBe(true);
    expect(readBody.safeParse({}).success).toBe(false);
    expect(readBody.safeParse({ ids: [ID], all: true }).success).toBe(false);
    expect(readBody.safeParse({ ids: ['nope'] }).success).toBe(false);
  });
  it('wants a reason for a suspension, a bounded duration, and a note for a takedown', async () => {
    const { suspendBody, handleReportBody } = await import('../src/modules/moderation/schema.js');
    expect(suspendBody.safeParse({ reason: 'Fake goods' }).success).toBe(true);
    expect(suspendBody.parse({ reason: 'Fake goods' }).blockPublishing).toBe(false);
    expect(suspendBody.safeParse({ reason: 'ab' }).success).toBe(false);
    expect(suspendBody.safeParse({ reason: 'Fake goods', durationDays: 0 }).success).toBe(false);
    expect(suspendBody.safeParse({ reason: 'Fake goods', durationDays: 366 }).success).toBe(false);
    expect(handleReportBody.safeParse({ action: 'dismiss' }).success).toBe(true);
    expect(handleReportBody.safeParse({ action: 'takedown' }).success).toBe(false);
    expect(handleReportBody.safeParse({ action: 'takedown', note: 'Counterfeit' }).success).toBe(true);
    expect(handleReportBody.safeParse({ action: 'delete' }).success).toBe(false);
  });
});
