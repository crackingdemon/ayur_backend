"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MailError = void 0;
exports.zeptoMailTransport = zeptoMailTransport;
exports.mailSettings = mailSettings;
exports.mailTransport = mailTransport;
exports.mailAvailableFor = mailAvailableFor;
exports.configureMailForTests = configureMailForTests;
const env_1 = require("../config/env");
/** permanent = retrying the same email cannot succeed (bad address, rejected sender, bad token). */
class MailError extends Error {
    permanent;
    constructor(message, permanent) {
        super(message);
        this.permanent = permanent;
        this.name = 'MailError';
    }
}
exports.MailError = MailError;
const SEND_TIMEOUT_MS = 20_000;
/** ZeptoMail (Zoho) HTTP API, the same service and account the Akhanda Yoga CRM uses. */
function zeptoMailTransport(apiUrl, token) {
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
            let res;
            try {
                res = await fetch(apiUrl, {
                    method: 'POST',
                    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: authorization },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
                });
            }
            catch (err) {
                throw new MailError(`Could not reach the mail service (${err instanceof Error ? err.message : String(err)}).`, false);
            }
            const raw = await res.text().catch(() => '');
            if (res.ok) {
                try {
                    return { ref: JSON.parse(raw).request_id };
                }
                catch {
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
function describeProviderError(raw) {
    try {
        const e = JSON.parse(raw).error;
        if (!e)
            return raw.slice(0, 300);
        const details = (e.details ?? []).map((d) => [d.target, d.message].filter(Boolean).join(' ')).filter(Boolean);
        return [e.code, e.message, details.join('; ')].filter(Boolean).join(' · ').slice(0, 500);
    }
    catch {
        return raw.slice(0, 300);
    }
}
let settings = {
    from: env_1.env.mail.from,
    fromName: env_1.env.mail.fromName,
    replyTo: env_1.env.mail.replyTo,
    cc: env_1.env.mail.cc,
    orgIds: env_1.env.mail.orgIds,
};
let transport = env_1.env.mail.token ? zeptoMailTransport(env_1.env.mail.apiUrl, env_1.env.mail.token) : null;
function mailSettings() {
    return settings;
}
function mailTransport() {
    return transport;
}
/** The server can email this clinic's patients: a sender is set up and the clinic is on the list. */
function mailAvailableFor(organizationId) {
    return Boolean(transport && settings.from && settings.orgIds.includes(organizationId));
}
/** Tests only: swap the transport and settings. */
function configureMailForTests(next, overrides = {}) {
    transport = next;
    settings = { ...settings, ...overrides };
}
