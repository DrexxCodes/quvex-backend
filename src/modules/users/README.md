# users

Admin "Users" page (scopes `users.view`, `users.disable`, `users.reset`). `GET /admin/users?email=` returns the profile (with sign-in facts from auth), referral data, the store with its counts, the first page of withdrawals and the push devices from Firestore.
`GET /admin/users/:id/withdrawals` pages the rest. `POST /admin/users/:id/disable|enable|password-reset`.

- Disabled accounts: `profiles.disabled_at` makes `authRepository.loadContext` return null, so the person is a guest from their next request; the Supabase ban stops new sign-ins; their devices are removed.
- Nobody acts on their own account or on a super admin; only a super admin acts on another admin (`assertMayManage`).
- Password reset: the link is generated server-side (`generateLink`, type recovery) and emailed through the normal mailer; the admin never sees it. It opens the frontend `/auth/confirm`.
- Every change is audited (`user.disable`, `user.enable`, `user.password_reset`).
