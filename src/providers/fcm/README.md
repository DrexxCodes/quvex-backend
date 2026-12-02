# FCM push

`firebaseApp()` initialises Firebase Admin from `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY`
(no service-account JSON). It returns null when they are unset, so local dev skips push. Required when `APP_ENV=prod`.

Stage 10 adds: device token registry, topic sends for seller alerts, retry with backoff.
