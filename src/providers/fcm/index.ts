import { cert, getApps, initializeApp } from 'firebase-admin/app';
import type { App } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import type { Messaging, MulticastMessage } from 'firebase-admin/messaging';
import { config } from '../../config/index.js';
import { absoluteLink } from '../../lib/link.js';

/** Env files and hosts often store the key with literal "\n" (and sometimes wrapping quotes). Restore real newlines. */
export function normalizePrivateKey(raw: string): string {
  return raw.trim().replace(/^"|"$/g, '').replace(/\\n/g, '\n');
}

let app: App | undefined;

/**
 * Firebase Admin from three env vars (project id, client email, private key), not a service-account JSON file.
 * Returns null when they are not set (local dev), so callers skip push instead of crashing.
 */
export function firebaseApp(): App | null {
  if (app) return app;
  const { FIREBASE_PROJECT_ID: projectId, FIREBASE_CLIENT_EMAIL: clientEmail, FIREBASE_PRIVATE_KEY: privateKey } = config;
  if (!projectId || !clientEmail || !privateKey) return null;

  app =
    getApps()[0] ??
    initializeApp({
      credential: cert({ projectId, clientEmail, privateKey: normalizePrivateKey(privateKey) }),
      projectId,
    });
  return app;
}

export function messaging(): Messaging | null {
  const a = firebaseApp();
  return a ? getMessaging(a) : null;
}

// ------------------------------------------------------------------------------------------------ sending

export interface PushMessage {
  title: string;
  body: string;
  /** An in-app path ("/orders/..."). The service worker opens it when the notification is tapped. */
  link?: string | null | undefined;
  /** Same tag = the newer notification replaces the older one on the phone. */
  tag?: string | undefined;
}

/** What Firebase answers for one token. Kept narrow so tests do not need the SDK. */
export interface TokenResult {
  success: boolean;
  errorCode?: string | undefined;
}
export interface PushTransport {
  /** At most 500 tokens. One result per token, in order. */
  multicast(tokens: string[], message: Omit<MulticastMessage, 'tokens'>): Promise<TokenResult[]>;
}

/** The real thing. Null when Firebase is not configured (local dev). */
export function firebaseTransport(): PushTransport | null {
  const m = messaging();
  if (!m) return null;
  return {
    async multicast(tokens, message) {
      const res = await m.sendEachForMulticast({ ...message, tokens });
      return res.responses.map((r) => ({ success: r.success, errorCode: r.error?.code }));
    },
  };
}

/**
 * A token that will never work again: the app was uninstalled, the user revoked permission, or the token was mangled. Delete it.
 * Only these two. Anything else (a payload FCM refuses, a Firebase project that does not match, a bad server key) says nothing about the
 * token, so it is reported as a failure and the devices stay: deleting them would hide the real problem and empty the collection.
 */
const DEAD_TOKEN_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);
export const isDeadToken = (code: string | undefined): boolean => Boolean(code && DEAD_TOKEN_CODES.has(code));

/** Errors that retrying cannot fix: the server's Firebase settings or the message itself are wrong. */
const SETUP_HINTS: Record<string, string> = {
  'messaging/mismatched-credential': "the server's Firebase project is not the one the web app uses (check FIREBASE_* on the server against NEXT_PUBLIC_FIREBASE_* on the site)",
  'messaging/third-party-auth-error': 'the web push certificate (VAPID key) does not belong to this Firebase project',
  'messaging/authentication-error': "the server's Firebase service account was rejected (check FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY)",
  'messaging/invalid-argument': 'FCM refused the message itself',
  'messaging/invalid-payload': 'FCM refused the message itself',
  'messaging/sender-id-mismatch': "the token belongs to another Firebase project's sender id",
  'app/invalid-credential': "the server's Firebase credentials are not valid",
};
export const setupHint = (code: string | undefined): string | undefined => (code ? SETUP_HINTS[code] : undefined);

export class PushError extends Error {
  constructor(
    message: string,
    public readonly transient: boolean,
  ) {
    super(message);
    this.name = 'PushError';
  }
}

export interface PushOutcome {
  /** How many devices accepted it. */
  sent: number;
  /** Tokens to delete. */
  dead: string[];
}

const CHUNK = 500;

export const push = {
  /**
   * Sends one notification to every device of one person. Dead tokens come back so the caller can delete them.
   * Throws PushError(transient) only when nothing was delivered and at least one failure may pass (FCM down, quota): then the job retries later.
   */
  async send(tokens: string[], msg: PushMessage, transport: PushTransport | null = firebaseTransport()): Promise<PushOutcome> {
    if (!transport) throw new PushError('Push is not configured', false);
    if (!tokens.length) return { sent: 0, dead: [] };
    const link = absoluteLink(msg.link ?? '/notifications', config.APP_URL)!;
    const message: Omit<MulticastMessage, 'tokens'> = {
      notification: { title: msg.title.slice(0, 120), body: msg.body.slice(0, 240) },
      // the service worker reads title, body and `link` from here; `link` is a full address so it opens the right page from any origin
      data: { link, ...(msg.tag ? { tag: msg.tag } : {}) },
      webpush: { headers: { Urgency: 'high', TTL: '86400' }, notification: { icon: '/icons/icon-192.png', ...(msg.tag ? { tag: msg.tag } : {}) } },
      android: { priority: 'high' },
    };

    let sent = 0;
    let transientFailure = false;
    let setupFailure: string | undefined;
    const dead: string[] = [];
    for (let i = 0; i < tokens.length; i += CHUNK) {
      const chunk = tokens.slice(i, i + CHUNK);
      let results: TokenResult[];
      try {
        results = await transport.multicast(chunk, message);
      } catch {
        transientFailure = true;
        continue;
      }
      results.forEach((r, idx) => {
        if (r.success) sent += 1;
        else if (isDeadToken(r.errorCode)) dead.push(chunk[idx]!);
        else if (setupHint(r.errorCode)) setupFailure ??= r.errorCode;
        else transientFailure = true;
      });
    }
    if (sent === 0 && setupFailure) throw new PushError(`Push rejected (${setupFailure}): ${setupHint(setupFailure)}`, false);
    if (sent === 0 && transientFailure) throw new PushError('Firebase could not deliver the notification right now', true);
    return { sent, dead };
  },
};
