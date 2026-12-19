import { env } from '../config/env';

/**
 * Outgoing email. Only the mail worker sends: everything else queues rows in
 * EmailOutbox (see services/patientEmail.service.ts).
 *
 * The sender identity (token, from address, reply-to, copies) comes from the
 * server's environment and is never stored in the database. It belongs to the
 * clinics listed in MAIL_ORG_IDS, so no other clinic can send with it.
 */

export interface OutgoingMail {
  from: { address: string; name: string };
  to: { address: string; name?: string | null };
  cc: string[];
  replyTo?: string | null;
  subject: string;
  html: string;
  text: string;
  /** base64 content */
  attachments?: { name: string; mimeType: string; content: string }[];
  /** Our id for the email, echoed in the provider's logs. */
  reference?: string;
}

/** permanent = retrying the same email cannot succeed (bad address, rejected sender, bad token). */
export class MailError extends Error {
  constructor(
    message: string,
    public readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'MailError';
  }
}

export interface MailTransport {
  send(mail: OutgoingMail): Promise<{ ref?: string }>;
}

export interface MailSettings {
  from?: string;
  fromName?: string;
  replyTo?: string;
  cc: string[];
  orgIds: string[];
}

const SEND_TIMEOUT_MS = 20_000;

/** ZeptoMail (Zoho) HTTP API, the same service and account the Akhanda Yoga CRM uses. */
export function zeptoMailTransport(apiUrl: string, token: string): MailTransport {
  const authorization = /^Zoho-enczapikey\s/i.test(token) ? token : `Zoho-enczapikey ${token}`;
  return {
    async send(mail) {
      const body = {
        from: { address: mail.from.address, name: mail.from.name },
        to: [{ email_address: { address: mail.to.address, ...(mail.to.name ? { name: mail.to.name } : {}) } }],
        ...(mail.cc.length > 0 ? { cc: mail.cc.map((address) => ({ email_address: { address } })) } : {}),
        ...(mail.replyTo ? { reply_to: [{ address: mail.replyTo }] } : {}),
        subject: mail.subject,
        htmlbody: mail.html,
        textbody: mail.text,
        track_clicks: false,
        track_opens: false,
        ...(mail.reference ? { client_reference: mail.reference } : {}),
        ...(mail.attachments?.length
          ? { attachments: mail.attachments.map((a) => ({ name: a.name, mime_type: a.mimeType, content: a.content })) }
          : {}),
      };

      let res: Response;
      try {
        res = await fetch(apiUrl, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: authorization },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch (err) {
        throw new MailError(`Could not reach the mail service (${err instanceof Error ? err.message : String(err)}).`, false);
      }

      const raw = await res.text().catch(() => '');
      if (res.ok) {
        try {
          return { ref: (JSON.parse(raw) as { request_id?: string }).request_id };
        } catch {
          return {};
        }
      }
      const detail = describeProviderError(raw);
      // 408/429/5xx: busy or down, try again later. Any other 4xx: this email can never be accepted as it is.
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      throw new MailError(`The mail service refused the email (HTTP ${res.status}${detail ? `: ${detail}` : ''}).`, !retryable);
    },
  };
}

/** ZeptoMail error bodies: { error: { code, message, details: [{ code, message, target }] } }. */
function describeProviderError(raw: string): string {
  try {
    const e = (JSON.parse(raw) as { error?: { code?: string; message?: string; details?: { message?: string; target?: string }[] } }).error;
    if (!e) return raw.slice(0, 300);
    const details = (e.details ?? []).map((d) => [d.target, d.message].filter(Boolean).join(' ')).filter(Boolean);
    return [e.code, e.message, details.join('; ')].filter(Boolean).join(' · ').slice(0, 500);
  } catch {
    return raw.slice(0, 300);
  }
}

let settings: MailSettings = {
  from: env.mail.from,
  fromName: env.mail.fromName,
  replyTo: env.mail.replyTo,
  cc: env.mail.cc,
  orgIds: env.mail.orgIds,
};
let transport: MailTransport | null = env.mail.token ? zeptoMailTransport(env.mail.apiUrl, env.mail.token) : null;

export function mailSettings(): MailSettings {
  return settings;
}

export function mailTransport(): MailTransport | null {
  return transport;
}

/** The server can email this clinic's patients: a sender is set up and the clinic is on the list. */
export function mailAvailableFor(organizationId: string): boolean {
  return Boolean(transport && settings.from && settings.orgIds.includes(organizationId));
}

/** Tests only: swap the transport and settings. */
export function configureMailForTests(next: MailTransport | null, overrides: Partial<MailSettings> = {}): void {
  transport = next;
  settings = { ...settings, ...overrides };
}
