# iam

Teams and scopes (Stage 11).

- **Scopes** (`scopes.ts`): one `view` scope per admin page, plus one scope per action that changes something. A scope can `require` another (Approve needs View); granting one grants the other, revoking View revokes what depends on it.
- **Policy** (`route-scopes.ts`): the table of "METHOD /admin/route" to scope. `plugins/scopes.ts` enforces it on every request and the server refuses to start if an /admin route is not in the table.
- **Super admin**: made by `pnpm make-admin` (`admin_members.is_super`). Holds every scope, cannot be edited or removed from the app.
- **Fresh on every request**: `authRepository.loadContext` reads the scopes with the role, so switching a scope or an admin off applies on the next call.
- **IAM endpoint**: `GET /iam/me` returns the scopes and the catalogue; the admin layout builds the menu from it.
- **Teams**: `GET|POST /admin/team`, `PATCH|DELETE /admin/team/:userId`. Only a super admin adds or removes admins. A teammate with `team.manage` can only grant or revoke scopes they hold, never their own, never a super admin's.
- Every change writes an audit row (`team.add`, `team.update`, `team.remove`) in the same transaction.
