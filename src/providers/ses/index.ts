import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { config } from '../../config/index.js';
import { slugify } from '../../lib/slug.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Styled version. Plain-text clients get `text`. */
  html?: string | undefined;
  /**
   * The store the mail is about. Post-purchase mail is sent as `<storename>@<EMAIL_DOMAIN>` (PRD 5.14); without a store it comes from `quvex@`.
   */
  store?: string | undefined;
}

/** A send that failed. `transient` means trying again later can work (throttling, SES down, network); otherwise it never will. */
export class MailError extends Error {
  constructor(
    message: string,
    public readonly transient: boolean,
  ) {
    super(message);
    this.name = 'MailError';
  }
}

/** Local parts people would trust as the platform or a mailbox admin: a store called "Postmaster" must not send as postmaster@. */
const RESERVED_LOCALS = new Set(['postmaster', 'abuse', 'admin', 'administrator', 'hostmaster', 'webmaster', 'root', 'security', 'support', 'noreply', 'no-reply', 'billing', 'mailer-daemon', 'quvex']);

/** `"Ada's Store via Quvex" <adas-store@quvex.com>`. Pure, so it is tested without SES. Header-breaking characters never reach the display name. */
export function senderFor(store: string | undefined, domain: string): { address: string; display: string; header: string } {
  const slug = store ? slugify(store).slice(0, 40).replace(/-+$/g, '') : '';
  const local = !slug ? 'quvex' : RESERVED_LOCALS.has(slug) && store ? `${slug}-store` : slug;
  const address = `${local}@${domain}`;
  const clean = (store ?? '').replace(/[\r\n"<>\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const display = clean ? `${clean} via Quvex` : 'Quvex';
  return { address, display, header: `"${display}" <${address}>` };
}

const PERMANENT = new Set(['MessageRejected', 'BadRequestException']);

/** SES said no for good (a bad address, a rejected message) or only for now (throttled, paused, a 5xx, a dropped connection)? */
export function isTransientSesError(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  if (e?.name && PERMANENT.has(e.name)) return false;
  const status = e?.$metadata?.httpStatusCode;
  if (status !== undefined && status >= 400 && status < 500 && status !== 429) return false;
  return true;
}

let client: SESv2Client | undefined;
function ses(): SESv2Client {
  client ??= new SESv2Client({
    region: config.AWS_SES_REGION!,
    credentials: { accessKeyId: config.AWS_SES_ACCESS_KEY_ID!, secretAccessKey: config.AWS_SES_SECRET_ACCESS_KEY! },
  });
  return client;
}

/** Subject lines are one line: a stray newline would be a header injection. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);

/** Tests replace this. */
export const mailer = {
  /**
   * PRD 5.14: `local` logs a preview and sends nothing; `prod` sends through Amazon SES (the three SES keys come from env, and prod refuses to boot without them).
   * Throws MailError on failure so callers can tell "try again later" from "never".
   */
  async send(mail: Mail, log: { info: (o: object, m: string) => void }): Promise<void> {
    if (config.APP_ENV !== 'prod') {
      log.info({ to: mail.to, subject: mail.subject, store: mail.store, text: mail.text }, 'email preview (not sent in local)');
      return;
    }
    const from = senderFor(mail.store, config.EMAIL_DOMAIN!);
    try {
      await ses().send(
        new SendEmailCommand({
          FromEmailAddress: from.header,
          Destination: { ToAddresses: [mail.to] },
          Content: {
            Simple: {
              Subject: { Data: oneLine(mail.subject), Charset: 'UTF-8' },
              Body: { Text: { Data: mail.text, Charset: 'UTF-8' }, ...(mail.html ? { Html: { Data: mail.html, Charset: 'UTF-8' } } : {}) },
            },
          },
        }),
      );
    } catch (err) {
      throw new MailError(`SES: ${(err as Error).message ?? 'send failed'}`.slice(0, 300), isTransientSesError(err));
    }
  },
};
