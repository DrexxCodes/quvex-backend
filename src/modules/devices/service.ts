import type { FastifyBaseLogger } from 'fastify';
import { badRequest, notFound } from '../../lib/errors.js';
import { PushError } from '../../providers/fcm/index.js';
import { auditRepository } from '../audit/repository.js';
import type { AuthContext } from '../auth/types.js';
import { deviceStore } from '../notifications/devices.js';
import { devicesRepository as repo } from './repository.js';

/** Push is optional (local dev has no Firebase). Run a push step and treat "not configured" as nothing to do. */
async function pushStep<T>(fallback: T, fn: () => Promise<T>, log?: FastifyBaseLogger): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof PushError)) log?.warn({ err }, 'push device step failed');
    return fallback;
  }
}

const actorOf = (a: AuthContext) => ({ actorId: a.userId, actorEmail: a.email });

export const devicesService = {
  /** Logged-in devices (Supabase sessions) and the devices that receive my notifications (Firestore). */
  async list(auth: AuthContext, log?: FastifyBaseLogger) {
    const [sessions, push] = await Promise.all([
      repo.sessions(auth.userId),
      pushStep<{ ok: boolean; items: Awaited<ReturnType<typeof deviceStore.listOf>> }>({ ok: false, items: [] }, async () => ({ ok: true, items: await deviceStore.listOf(auth.userId) }), log),
    ]);
    return {
      sessions: sessions.map((s) => ({ ...s, current: s.id === auth.sessionId })),
      pushDevices: push.items.map((d) => ({ id: d.id, platform: d.platform, userAgent: d.userAgent, lastSeenAt: d.lastSeenAt, tokenTail: d.tokenTail, thisSession: Boolean(auth.sessionId) && d.sessionId === auth.sessionId })),
      pushAvailable: push.ok,
    };
  },

  /**
   * Signs one other device out. Its refresh tokens go with the session, so it cannot get a new access token, and the notification
   * devices that registered from it are removed too. Your own session is refused: signing out is the sign-out button.
   */
  async revokeSession(auth: AuthContext, sessionId: string, log?: FastifyBaseLogger) {
    if (sessionId === auth.sessionId) throw badRequest('This is the device you are using now. Use Sign out for it.');
    if ((await repo.revoke(auth.userId, sessionId)) === 0) throw notFound('That device is already signed out');
    const pushRemoved = await pushStep(0, () => deviceStore.removeBySession(auth.userId, sessionId), log);
    await auditRepository.record({ ...actorOf(auth), action: 'account.session_revoked', entityType: 'user', entityId: auth.userId, details: { sessionId, pushRemoved } });
    return { ok: true as const, removed: 1 };
  },

  /** Signs out every device except this one. Notification devices of other sessions go too; `keepDeviceId` is this browser's own push device. */
  async revokeOthers(auth: AuthContext, keepDeviceId: string | undefined, log?: FastifyBaseLogger) {
    if (!auth.sessionId) throw badRequest('Sign out and in again first, so this device can be told apart from the others.');
    const removed = await repo.revokeOthers(auth.userId, auth.sessionId);
    const pushRemoved = await pushStep(
      0,
      async () => {
        const mine = (await deviceStore.listOf(auth.userId)).filter((d) => d.sessionId === auth.sessionId).map((d) => d.id);
        return deviceStore.removeAllExcept(auth.userId, keepDeviceId ? [...mine, keepDeviceId] : mine);
      },
      log,
    );
    await auditRepository.record({ ...actorOf(auth), action: 'account.sessions_revoked_others', entityType: 'user', entityId: auth.userId, details: { removed, pushRemoved } });
    return { ok: true as const, removed };
  },

  /** Stops notifications going to one device. If that device is still signed in it can switch them on again, so sign it out too. */
  async revokePushDevice(auth: AuthContext, id: string, log?: FastifyBaseLogger) {
    const ok = await pushStep(false, () => deviceStore.revoke(auth.userId, id), log);
    if (!ok) throw notFound('That device is not receiving your notifications');
    await auditRepository.record({ ...actorOf(auth), action: 'account.push_device_revoked', entityType: 'user', entityId: auth.userId });
    return { ok: true as const, removed: 1 };
  },
};
