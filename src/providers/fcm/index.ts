import { cert, getApps, initializeApp } from 'firebase-admin/app';
import type { App } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import type { Messaging } from 'firebase-admin/messaging';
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
