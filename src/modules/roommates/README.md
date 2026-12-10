# roommates

Roommate Finder (PRD 5.17) and reports.

- **Who posts:** a Verified Student, for an apartment already paid for (self-declared; an admin can check when `approvalRequiredRoommates` is on). Up to 3 live posts. 1 to 5 photos, a zone from the hierarchy, move-in date, their share of the rent, own gender and who they want to share with.
- **Feed:** public, keyset pages of 20. Filters: campus, zone, poster gender, budget range, move-in dates. **Same-gender matching** is `lookingAs`: only posters of that gender who would take that gender (or any).
- **Privacy:** lists and pages never carry phone numbers or emails (the avatar seed is a hash of the user id). `POST /roommates/:ref/contact` gives phone, WhatsApp and a ready-written message to a signed-in person and logs it.
- **Lifecycle:** `active -> expired` after `roommateExpiryDays` (free **renew**), **mark as filled**, remove. A rejected post goes back into review when edited.
- **Reports:** one per person per thing (roommate post, lodge, product, seller). Admins dismiss or act; acting on a roommate post removes it. Stage 10 adds the full moderation queue.
SQL: `sql/036_roommates.sql` (also `contact_logs`, which records the lodge agreement too).
