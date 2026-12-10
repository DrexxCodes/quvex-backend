import { cert, getApps, initializeApp } from 'firebase-admin/app';
import type { App } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import type { Messaging, MulticastMessage } from 'firebase-admin/messaging';
import { config } from '../../config/index.js';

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

/** A token that will never work again: the app was uninstalled, the user revoked permission, or the token was mangled. Delete it. */
const DEAD_TOKEN_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument', 'messaging/mismatched-credential']);
export const isDeadToken = (code: string | undefined): boolean => Boolean(code && DEAD_TOKEN_CODES.has(code));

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
/** FCM refuses a `link` that is not https, so a local http URL is left out and the service worker uses the data path instead. */
const absolute = (link: string | null | undefined) => (link && config.APP_URL.startsWith('https://') ? `${config.APP_URL.replace(/\/$/, '')}${link}` : undefined);

export const push = {
  /**
   * Sends one notification to every device of one person. Dead tokens come back so the caller can delete them.
   * Throws PushError(transient) only when nothing was delivered and at least one failure may pass (FCM down, quota): then the job retries later.
   */
  async send(tokens: string[], msg: PushMessage, transport: PushTransport | null = firebaseTransport()): Promise<PushOutcome> {
    if (!transport) throw new PushError('Push is not configured', false);
    if (!tokens.length) return { sent: 0, dead: [] };
    const link = absolute(msg.link);
    const message: Omit<MulticastMessage, 'tokens'> = {
      notification: { title: msg.title.slice(0, 120), body: msg.body.slice(0, 240) },
      data: { link: msg.link ?? '/', ...(msg.tag ? { tag: msg.tag } : {}) },
      webpush: { ...(link ? { fcmOptions: { link } } : {}), notification: { icon: '/icons/icon-192.png', ...(msg.tag ? { tag: msg.tag } : {}) } },
      android: { priority: 'high' },
    };

    let sent = 0;
    let transientFailure = false;
    const dead: string[] = [];
    for (let i = 0; i < tokens.length; i += CHUNK) {
      const chunk = tokens.slice(i, i + CHUNK);
      let results: TokenResult[];
      try {
        results = await transport.multicast(chunk, message);
      } catch (err) {
        transientFailure = true;
        void err;
        continue;
      }
      results.forEach((r, idx) => {
        if (r.success) sent += 1;
        else if (isDeadToken(r.errorCode)) dead.push(chunk[idx]!);
        else transientFailure = true;
      });
    }
    if (sent === 0 && transientFailure) throw new PushError('Firebase could not deliver the notification right now', true);
    return { sent, dead };
  },
};
