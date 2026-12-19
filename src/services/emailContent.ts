/**
 * Wording and layout of patient emails. Pure functions: everything they show is passed in,
 * so an email always describes the appointment exactly as it was when the email was queued.
 */

export type AppointmentEmailKind = 'confirmed' | 'rescheduled' | 'cancelled' | 'restored' | 'updated';

export interface AppointmentEmailInput {
  kind: AppointmentEmailKind;
  clinicName: string;
  branch: { name: string; address: string | null; phone: string | null } | null;
  patient: { name: string; patientCode: string };
  doctorName: string;
  start: Date;
  durationMinutes: number;
  timeZone: string;
  isOnline: boolean;
  meetingLink: string | null;
  /** Where replies go (shown as the way to ask for changes). */
  replyTo: string | null;
  /** The appointment's time before a reschedule. */
  previousStart?: Date | null;
  visitId: string;
  /** Increases with every email about the visit, so calendars replace the earlier version. */
  sequence: number;
  now?: Date;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  /** Calendar file for the appointment (not for a cancellation). */
  ics: string | null;
}

const TEAL = '#0f766e';
const INK = '#1f2937';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function part(d: Date, timeZone: string, options: Intl.DateTimeFormatOptions, type: Intl.DateTimeFormatPartTypes, locale = 'en-GB') {
  return new Intl.DateTimeFormat(locale, { timeZone, ...options }).formatToParts(d).find((p) => p.type === type)?.value ?? '';
}

/** "Tuesday, 22 December 2026" */
export function longDate(d: Date, timeZone: string): string {
  const o = { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' } as const;
  const f = new Intl.DateTimeFormat('en-GB', o);
  const get = (t: Intl.DateTimeFormatPartTypes) => f.formatToParts(d).find((p) => p.type === t)?.value ?? '';
  return `${get('weekday')}, ${get('day')} ${get('month')} ${get('year')}`;
}

/** "Tue 22 Dec" */
function shortDate(d: Date, timeZone: string): string {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short' });
  const get = (t: Intl.DateTimeFormatPartTypes) => f.formatToParts(d).find((p) => p.type === t)?.value ?? '';
  return `${get('weekday')} ${get('day')} ${get('month')}`;
}

/** "10:00 AM" */
export function clockTime(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
}

/** "IST" for India; elsewhere "GMT+1" and the like. */
function zoneAbbrev(d: Date, timeZone: string): string {
  return part(d, timeZone, { timeZoneName: 'short' }, 'timeZoneName', 'en-IN') || timeZone;
}

/** "India Standard Time (GMT+05:30)" */
function zoneLong(d: Date, timeZone: string): string {
  const name = part(d, timeZone, { timeZoneName: 'long' }, 'timeZoneName', 'en-US');
  const offset = part(d, timeZone, { timeZoneName: 'longOffset' }, 'timeZoneName', 'en-US');
  return name && offset && name !== offset ? `${name} (${offset})` : name || offset || timeZone;
}

/** 20261222T043000Z */
const icsUtc = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

const linkLabel = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

function googleCalendarUrl(e: { title: string; start: Date; end: Date; details: string; location: string }): string {
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: e.title,
    dates: `${icsUtc(e.start)}/${icsUtc(e.end)}`,
    details: e.details,
    location: e.location,
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}

/** RFC 5545 text value. */
const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Lines longer than 75 bytes are folded (CRLF + space), never inside a UTF-8 character. */
function foldLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (bytes + size > limit) {
      out.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join('\r\n ');
}

export function buildIcs(e: {
  uid: string;
  sequence: number;
  start: Date;
  end: Date;
  title: string;
  description: string;
  location: string;
  url: string | null;
  now: Date;
}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//VaidyaOS//Appointments//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${e.uid}`,
    `SEQUENCE:${e.sequence}`,
    `DTSTAMP:${icsUtc(e.now)}`,
    `DTSTART:${icsUtc(e.start)}`,
    `DTEND:${icsUtc(e.end)}`,
    `SUMMARY:${icsText(e.title)}`,
    `DESCRIPTION:${icsText(e.description)}`,
    `LOCATION:${icsText(e.location)}`,
    ...(e.url ? [`URL:${e.url}`] : []),
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${icsText(e.title)}`,
    'TRIGGER:-PT15M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

export function renderAppointmentEmail(input: AppointmentEmailInput): RenderedEmail {
  const tz = input.timeZone;
  const start = input.start;
  const end = new Date(start.getTime() + input.durationMinutes * 60_000);
  const date = longDate(start, tz);
  const timeRange = `${clockTime(start, tz)} – ${clockTime(end, tz)}`;
  const when = `${shortDate(start, tz)}, ${clockTime(start, tz)} ${zoneAbbrev(start, tz)}`;
  const online = input.isOnline;
  const link = online ? input.meetingLink : null;
  const consult = online ? 'online consultation' : 'appointment';
  const branchPlace = input.branch ? [input.branch.name, input.branch.address].filter(Boolean).join(', ') : input.clinicName;
  const cancelled = input.kind === 'cancelled';

  const subject = {
    confirmed: `Confirmed: your ${consult} on ${when}`,
    rescheduled: `New time: your ${consult} is now on ${when}`,
    cancelled: `Cancelled: your ${consult} on ${when}`,
    restored: `Back on: your ${consult} on ${when}`,
    updated: `Updated: your ${consult} on ${when}`,
  }[input.kind];

  const lead = {
    confirmed: `Your ${consult} with ${input.doctorName} is confirmed.`,
    rescheduled: `Your ${consult} with ${input.doctorName} has moved to a new time.`,
    cancelled: `Your ${consult} with ${input.doctorName} on ${date} at ${clockTime(start, tz)} has been cancelled.`,
    restored: `Your ${consult} with ${input.doctorName} is back on.`,
    updated: `There is a change to your ${consult}. Here are the latest details.`,
  }[input.kind];

  const previous =
    input.kind === 'rescheduled' && input.previousStart && input.previousStart.getTime() !== start.getTime()
      ? `Previously ${longDate(input.previousStart, tz)} at ${clockTime(input.previousStart, tz)}.`
      : null;

  const rows: [string, string][] = cancelled
    ? []
    : [
        ['Date', date],
        ['Time', `${timeRange}, ${zoneLong(start, tz)}`],
        ['Vaidya', input.doctorName],
        ['Where', online ? 'Online, by video call' : branchPlace],
        ['Patient ID', input.patient.patientCode],
      ];

  const contact = input.branch?.phone
    ? `To change or cancel, reply to this email or call ${input.branch.phone}.`
    : 'To change or cancel, reply to this email.';
  const cancelledNext = 'If you did not ask for this, or would like a new time, just reply to this email.';
  const onlineTips = 'Please join 5 minutes early from a quiet place with a steady internet connection, and keep any reports or medicines you take at hand.';
  const noLinkYet = 'The joining link will be sent to you before the consultation.';

  const calendarTitle = `${online ? 'Online consultation' : 'Appointment'} with ${input.doctorName} (${input.clinicName})`;
  const calendarDetails = [
    link ? `Join: ${link}` : null,
    `Vaidya: ${input.doctorName}`,
    `Patient ID: ${input.patient.patientCode}`,
    input.replyTo ? `Questions or changes: ${input.replyTo}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  const calendarLocation = online ? link ?? 'Online' : branchPlace;
  const gcal = cancelled ? null : googleCalendarUrl({ title: calendarTitle, start, end, details: calendarDetails, location: calendarLocation });

  const ics = cancelled
    ? null
    : buildIcs({
        uid: `visit-${input.visitId}@vaidyaos`,
        sequence: input.sequence,
        start,
        end,
        title: calendarTitle,
        description: calendarDetails,
        location: calendarLocation,
        url: link,
        now: input.now ?? new Date(),
      });

  // ---- Plain text ----
  const text = [
    `Namaste ${input.patient.name},`,
    '',
    lead,
    ...(previous ? [previous] : []),
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(rows.length ? [''] : []),
    ...(!cancelled && online ? (link ? [`Join the consultation: ${link}`, '', onlineTips, ''] : [noLinkYet, '']) : []),
    ...(gcal ? [`Add to Google Calendar: ${gcal}`, 'A calendar file (invite.ics) is attached for Apple Calendar, Outlook and others.', ''] : []),
    cancelled ? cancelledNext : contact,
    '',
    'With warm regards,',
    input.clinicName,
  ].join('\n');

  // ---- HTML ----
  const p = (html: string, style = '') => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:${INK};${style}">${html}</p>`;
  const table = rows.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border:1px solid ${LINE};border-radius:10px;border-collapse:separate;margin:4px 0 18px">${rows
        .map(
          ([k, v], i) =>
            `<tr><td style="padding:10px 14px;font-size:13px;color:${MUTED};width:110px;vertical-align:top;${i ? `border-top:1px solid ${LINE};` : ''}">${esc(k)}</td><td style="padding:10px 14px;font-size:15px;color:${INK};font-weight:600;${i ? `border-top:1px solid ${LINE};` : ''}">${esc(v)}</td></tr>`,
        )
        .join('')}</table>`
    : '';
  const join =
    !cancelled && online
      ? link
        ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 10px"><tr><td style="background:${TEAL};border-radius:8px"><a href="${esc(link)}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">Join the consultation</a></td></tr></table>` +
          p(`Or open this link: <a href="${esc(link)}" style="color:${TEAL}">${esc(linkLabel(link))}</a>`, `font-size:13px;color:${MUTED}`) +
          p(esc(onlineTips), `font-size:14px;color:${MUTED}`)
        : p(esc(noLinkYet))
      : '';
  const calendar = gcal
    ? p(
        `<a href="${esc(gcal)}" style="color:${TEAL};font-weight:600">Add to Google Calendar</a><br><span style="color:${MUTED};font-size:13px">A calendar file (invite.ics) is attached for Apple Calendar, Outlook and others.</span>`,
        'font-size:14px',
      )
    : '';

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f6f8">
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#f4f6f8"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:#ffffff;border:1px solid ${LINE};border-radius:14px">
<tr><td style="padding:22px 26px;border-bottom:1px solid ${LINE};font-family:Arial,Helvetica,sans-serif">
<div style="font-size:18px;font-weight:700;color:${TEAL}">${esc(input.clinicName)}</div>
</td></tr>
<tr><td style="padding:24px 26px;font-family:Arial,Helvetica,sans-serif">
${p(`Namaste ${esc(input.patient.name)},`)}
${p(esc(lead), cancelled ? '' : 'font-weight:600')}
${previous ? p(esc(previous), `font-size:14px;color:${MUTED}`) : ''}
${table}
${join}
${calendar}
${p(esc(cancelled ? cancelledNext : contact), 'font-size:14px')}
${p(`With warm regards,<br>${esc(input.clinicName)}`, 'margin:18px 0 0')}
</td></tr>
<tr><td style="padding:14px 26px;border-top:1px solid ${LINE};font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:${MUTED}">
${esc(branchPlace)}<br>You are receiving this email because an appointment was booked for you at ${esc(input.clinicName)}.
</td></tr>
</table>
</td></tr></table>
</body></html>`;

  return { subject, html, text, ics };
}

export function renderTestEmail(input: { clinicName: string; sentBy: string; meetingLink: string | null; timeZone: string; now?: Date }): RenderedEmail {
  const now = input.now ?? new Date();
  const subject = `Test email from ${input.clinicName}`;
  const lines = [
    'This is a test of appointment emails from VaidyaOS.',
    `Sent by ${input.sentBy} on ${longDate(now, input.timeZone)} at ${clockTime(now, input.timeZone)} ${zoneAbbrev(now, input.timeZone)}.`,
    input.meetingLink ? `Meeting link for online consultations: ${input.meetingLink}` : 'No meeting link is set yet for online consultations.',
    'A sample calendar file is attached, the same kind patients get with their appointment. There is no need to open it.',
    'If you can read this, patients will receive their appointment emails.',
  ];
  const text = [...lines, '', input.clinicName].join('\n');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(subject)}</title></head><body style="font-family:Arial,Helvetica,sans-serif;color:${INK};font-size:15px;line-height:1.55">${lines
    .map((l) => `<p style="margin:0 0 12px">${esc(l)}</p>`)
    .join('')}<p style="margin:18px 0 0;color:${TEAL};font-weight:700">${esc(input.clinicName)}</p></body></html>`;
  const start = new Date(Math.ceil(now.getTime() / 3_600_000) * 3_600_000 + 24 * 3_600_000);
  const ics = buildIcs({
    uid: `test-${now.getTime()}@vaidyaos`,
    sequence: 0,
    start,
    end: new Date(start.getTime() + 15 * 60_000),
    title: `Test only: appointment emails from ${input.clinicName}`,
    description: 'A test of appointment emails. You can delete this event.',
    location: 'Test',
    url: null,
    now,
  });
  return { subject, html, text, ics };
}
