import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { firebaseApp } from '../fcm/index.js';

/** Firestore through the same Firebase Admin app as push. Null when Firebase is not configured (local dev). */
export function firestore(): Firestore | null {
  const app = firebaseApp();
  return app ? getFirestore(app) : null;
}
