"use strict";
/**
 * Clinic-timezone helpers using the built-in Intl API (no extra dependency).
 * Every clinic has `Organization.timezone` (default Asia/Kolkata). "Today",
 * appointment times and schedules are always interpreted in that timezone,
 * never in the server's or the browser's timezone.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.isTimeString = exports.isDateString = void 0;
exports.isValidTimeZone = isValidTimeZone;
exports.zonedParts = zonedParts;
exports.parseDateString = parseDateString;
exports.parseTimeString = parseTimeString;
exports.zonedToUtc = zonedToUtc;
exports.zonedDayRange = zonedDayRange;
exports.todayInZone = todayInZone;
exports.addDays = addDays;
exports.weekdayOf = weekdayOf;
exports.fiscalYear = fiscalYear;
exports.minutesToHHMM = minutesToHHMM;
exports.hhmmToMinutes = hhmmToMinutes;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const formatterCache = new Map();
function formatter(timeZone) {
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
function isValidTimeZone(timeZone) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone });
        return true;
    }
    catch {
        return false;
    }
}
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function zonedParts(date, timeZone) {
    const parts = {};
    for (const p of formatter(timeZone).formatToParts(date))
        parts[p.type] = p.value;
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
function offsetMs(date, timeZone) {
    const p = zonedParts(date, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}
function parseDateString(value) {
    const m = DATE_RE.exec(value);
    if (!m)
        throw new Error(`Invalid date "${value}" (expected YYYY-MM-DD)`);
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
        throw new Error(`Invalid calendar date "${value}"`);
    }
    return { year, month, day };
}
function parseTimeString(value) {
    const m = TIME_RE.exec(value);
    if (!m)
        throw new Error(`Invalid time "${value}" (expected HH:mm)`);
    return { hour: Number(m[1]), minute: Number(m[2]) };
}
const isDateString = (v) => {
    try {
        parseDateString(v);
        return true;
    }
    catch {
        return false;
    }
};
exports.isDateString = isDateString;
const isTimeString = (v) => TIME_RE.test(v);
exports.isTimeString = isTimeString;
/** Wall-clock date + time in `timeZone` → UTC instant. DST-safe. */
function zonedToUtc(dateStr, timeStr, timeZone) {
    const { year, month, day } = parseDateString(dateStr);
    const { hour, minute } = parseTimeString(timeStr);
    const naive = Date.UTC(year, month - 1, day, hour, minute);
    const first = naive - offsetMs(new Date(naive), timeZone);
    const second = naive - offsetMs(new Date(first), timeZone);
    return new Date(second);
}
/** [start, end) of a calendar day in `timeZone`. Defaults to "today" there. */
function zonedDayRange(timeZone, dateStr) {
    const date = dateStr ?? todayInZone(timeZone);
    const { year, month, day } = parseDateString(date);
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    const nextStr = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
    return { start: zonedToUtc(date, '00:00', timeZone), end: zonedToUtc(nextStr, '00:00', timeZone), date };
}
function todayInZone(timeZone, now = new Date()) {
    const p = zonedParts(now, timeZone);
    return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}
function addDays(dateStr, days) {
    const { year, month, day } = parseDateString(dateStr);
    const d = new Date(Date.UTC(year, month - 1, day + days));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
/** Day of week (0 = Sunday) of a YYYY-MM-DD calendar date. */
function weekdayOf(dateStr) {
    const { year, month, day } = parseDateString(dateStr);
    return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}
/** Indian financial year (April–March) of `date` in `timeZone`, e.g. "2026-27". */
function fiscalYear(date, timeZone) {
    const p = zonedParts(date, timeZone);
    const startYear = p.month >= 4 ? p.year : p.year - 1;
    return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}
function minutesToHHMM(minutes) {
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
function hhmmToMinutes(value) {
    if (value === '24:00')
        return 1440;
    const { hour, minute } = parseTimeString(value);
    return hour * 60 + minute;
}
function pad(n) {
    return String(n).padStart(2, '0');
}
