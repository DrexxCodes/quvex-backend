# devices

Lets any signed-in person see and cut off the devices on their account.

- **Logged-in devices** are Supabase Auth sessions (`auth.sessions`). Read and removed through the SQL functions in `sql/046_devices.sql`, always scoped to the caller's user id. Deleting a session deletes its refresh tokens, so that device cannot renew its login.
- **Notification devices** are the Firestore `pushDevices` documents (see `notifications/devices.ts`). Each one stores the `sessionId` it registered from, so signing a session out also removes its notification devices.
- Your own session cannot be revoked here (use sign out). "Sign out all others" keeps this session and this browser's own notification device.
- A notification device revoked on its own can switch itself on again if it is still signed in. That is why the screen offers sign out for the same device.
- Every revoke is written to the audit log (`account.*`). No tokens or user agents are logged.
- `request.auth.sessionId` comes from the `session_id` claim of the verified access token (`lib/jwt-claims.ts`).
- The access token a revoked device already holds stops working as soon as Supabase checks its session (it does on each `getUser` call). If your project verifies tokens locally only, keep the JWT expiry short (Auth settings).
