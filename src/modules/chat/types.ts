export type ChatKind = 'direct' | 'group';
export type ChatStatus = 'open' | 'closed';
export type MemberRole = 'admin' | 'member';
export type Badge = 'student' | 'merchant' | 'lodge_agent' | 'alumni';
export type ItemType = 'product' | 'lodge' | 'roommate_post';
export type TargetType = ItemType | 'seller';

/** One person as another member of a chat sees them. `memberId` is the handle inside this chat: the profile id never leaves the server. */
export interface Person {
  memberId: string;
  name: string;
  avatarSeed: string;
  avatarKind: 'buyer' | 'seller';
  logoUrl: string | null;
  badge: Badge | null;
  username: string | null;
  role: MemberRole;
}

/** What a chat was started from. */
export interface ChatContext {
  type: TargetType;
  id: string;
  title: string;
  imageUrl: string | null;
  href: string;
}

/** An item a person attaches to a message (a snapshot, so the card still reads right if the item changes later). */
export interface Attachment {
  type: ItemType;
  id: string;
  title: string;
  subtitle: string | null;
  priceKobo: number | null;
  /** "per year", "your share" */
  priceNote: string | null;
  imageUrl: string | null;
  href: string;
}

export interface AvatarPreview {
  seed: string;
  kind: 'buyer' | 'seller';
  logoUrl: string | null;
}

export interface ConversationView {
  id: string;
  kind: ChatKind;
  name: string | null;
  status: ChatStatus;
  myMemberId: string;
  myRole: MemberRole;
  muted: boolean;
  unread: number;
  memberCount: number;
  /** The other person, for a direct chat. */
  peer: Person | null;
  /** Up to three faces, for a room. */
  previews: AvatarPreview[];
  lastMessage: { preview: string; at: string; mine: boolean } | null;
  context: ChatContext | null;
  activityAt: string;
  createdAt: string;
}

export interface MessageView {
  id: string;
  clientId: string | null;
  conversationId: string;
  senderMemberId: string | null;
  kind: 'text' | 'attachment' | 'system';
  body: string;
  attachment: Attachment | null;
  createdAt: string;
}

export interface MemberRow {
  memberId: string;
  userId: string;
  role: MemberRole;
  muted: boolean;
  visibleFrom: string;
  conversationKind: ChatKind;
  conversationStatus: ChatStatus;
  conversationName: string | null;
}

export interface AttachmentDetail extends Attachment {
  description: string;
  photos: string[];
  facts: Array<{ label: string; value: string }>;
  available: boolean;
  ownerName: string | null;
}

export interface PeerProfile {
  person: Person;
  bio: string | null;
  coverUrl: string | null;
  kind: 'merchant' | 'lodge_agent' | 'student' | null;
  joinedAt: string | null;
  store: { username: string; storeName: string } | null;
  recent: Attachment[];
}

export type ReportTarget = { type: 'user'; memberId: string } | { type: 'room' };
export type ReportReason = 'off_platform' | 'scam' | 'abuse' | 'spam' | 'unsafe' | 'other';

export interface Evidence {
  conversationKind: ChatKind;
  conversationName: string | null;
  members: Array<{ memberId: string; name: string; email: string | null }>;
  messages: Array<{ at: string; from: string; memberId: string | null; kind: string; body: string; attachment: string | null }>;
  createdAt: string;
}
