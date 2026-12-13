/** One inbox entry, as the app shows it. */
export interface NotificationView {
  id: string;
  kind: string;
  title: string;
  body: string;
  /** An in-app path, or null. */
  link: string | null;
  read: boolean;
  createdAt: string;
}

export type Channel = 'email' | 'push';

/** A row claimed by the delivery job, with what it still has to send. */
export interface DeliveryRow {
  id: string;
  userId: string | null;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  data: Record<string, unknown>;
  /** Where the email goes: the address on the notification, else the profile address. */
  toEmail: string | null;
  emailDue: boolean;
  pushDue: boolean;
  emailAttempts: number;
  pushAttempts: number;
}

export type Outcome =
  | { status: 'sent' }
  | { status: 'skipped'; note?: string }
  | { status: 'retry'; error: string; transient: boolean };

/** One admin message, as the history list shows it. */
export interface BroadcastView {
  id: string;
  audience: 'user' | 'buyers' | 'sellers' | 'staff' | 'all';
  targetEmail: string | null;
  title: string;
  body: string;
  link: string | null;
  inApp: boolean;
  recipients: number;
  pushDevices: number;
  pushSent: number;
  pushError: string | null;
  sentByEmail: string | null;
  createdAt: string;
}
