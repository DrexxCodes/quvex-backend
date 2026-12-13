# FCM push

`firebaseApp()` initialises Firebase Admin from `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY`
(no service-account JSON). It returns null when they are unset (a warning is logged at start). Required when `APP_ENV=prod`.

`push.send` multicasts 500 tokens at a time. Only an unregistered or invalid token is returned in `dead` (to delete); setup errors such as
`messaging/mismatched-credential` throw a permanent `PushError` that names the cause. Devices are stored in Firestore: see `modules/notifications/devices.ts`.
