# chat

One-to-one chats and group rooms (max 10), with attachments, reports and push.

- **Privacy**: other people are only ever shown as a `memberId` (chat_members.id). Profile ids never leave the server. Messages store the member id, because the Realtime row is visible to members.
- **Writes** go through the API only. The browser reads over Supabase Realtime (RLS: members only) and catches up with `GET .../messages?since=`.
- **Direct chats**: `direct_key` (two ids, sorted) makes one chat per pair.
- **Rooms**: built from your own direct chats, or joined by invite code. The member limit is a trigger (`chat_enforce_member_limit`) so races cannot exceed 10.
- **Reports** reuse `reports` (`chat_user`, `chat_room`) and keep a snapshot in `chat_report_snapshots`.
- **Push**: `push.ts` sends directly, one tag per chat. A failure is logged, never thrown.
