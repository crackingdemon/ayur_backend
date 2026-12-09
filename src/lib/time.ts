/**
 * Clinic-timezone helpers using the built-in Intl API (no extra dependency).
 * Every clinic has `Organization.timezone` (default Asia/Kolkata). "Today",
 * appointment times and schedules are always interpreted in that timezone,
 * never in the server's or the browser's timezone.
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(date)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS[parts.weekday],
  };
}

/** Offset of `timeZone` from UTC at `date`, in ms (IST = +19_800_000). */
function offsetMs(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

export function parseDateString(value: string): { year: number; month: number; day: number } {
  const m = DATE_RE.exec(value);
  if (!m) throw new Error(`Invalid date "${value}" (expected YYYY-MM-DD)`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`Invalid calendar date "${value}"`);
  }
  return { year, month, day };
}

export function parseTimeString(value: string): { hour: number; minute: number } {
  const m = TIME_RE.exec(value);
  if (!m) throw new Error(`Invalid time "${value}" (expected HH:mm)`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

export const isDateString = (v: string) => {
  try {
    parseDateString(v);
    return true;
  } catch {
    return false;
  }
};
export const isTimeString = (v: string) => TIME_RE.test(v);

/** Wall-clock date + time in `timeZone` → UTC instant. DST-safe. */
export function zonedToUtc(dateStr: string, timeStr: string, timeZone: string): Date {
  const { year, month, day } = parseDateString(dateStr);
  const { hour, minute } = parseTimeString(timeStr);
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const first = naive - offsetMs(new Date(naive), timeZone);
  const second = naive - offsetMs(new Date(first), timeZone);
  return new Date(second);
}

/** [start, end) of a calendar day in `timeZone`. Defaults to "today" there. */
export function zonedDayRange(timeZone: string, dateStr?: string): { start: Date; end: Date; date: string } {
  const date = dateStr ?? todayInZone(timeZone);
  const { year, month, day } = parseDateString(date);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const nextStr = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
  return { start: zonedToUtc(date, '00:00', timeZone), end: zonedToUtc(nextStr, '00:00', timeZone), date };
}

export function todayInZone(timeZone: string, now: Date = new Date()): string {
  const p = zonedParts(now, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function addDays(dateStr: string, days: number): string {
  const { year, month, day } = parseDateString(dateStr);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Day of week (0 = Sunday) of a YYYY-MM-DD calendar date. */
export function weekdayOf(dateStr: string): number {
  const { year, month, day } = parseDateString(dateStr);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Indian financial year (April–March) of `date` in `timeZone`, e.g. "2026-27". */
export function fiscalYear(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  const startYear = p.month >= 4 ? p.year : p.year - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

export function minutesToHHMM(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function hhmmToMinutes(value: string): number {
  if (value === '24:00') return 1440;
  const { hour, minute } = parseTimeString(value);
  return hour * 60 + minute;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
