import { describe, expect, it } from 'vitest';
import { addDays, fiscalYear, hhmmToMinutes, minutesToHHMM, todayInZone, weekdayOf, zonedDayRange, zonedToUtc } from '../src/lib/time';
import { paiseToDecimalString, toPaise } from '../src/lib/money';

describe('clinic timezone helpers', () => {
  it('interprets a booking time in the clinic timezone', () => {
    expect(zonedToUtc('2026-03-10', '10:00', 'Asia/Kolkata').toISOString()).toBe('2026-03-10T04:30:00.000Z');
    expect(zonedToUtc('2026-03-10', '00:15', 'Asia/Kolkata').toISOString()).toBe('2026-03-09T18:45:00.000Z');
  });

  it('computes the clinic day range (not the server day)', () => {
    const r = zonedDayRange('Asia/Kolkata', '2026-03-10');
    expect(r.start.toISOString()).toBe('2026-03-09T18:30:00.000Z');
    expect(r.end.toISOString()).toBe('2026-03-10T18:30:00.000Z');
  });

  it('knows "today" in the clinic even when UTC is still yesterday', () => {
    // 20:00 UTC on 9 Mar = 01:30 IST on 10 Mar
    expect(todayInZone('Asia/Kolkata', new Date('2026-03-09T20:00:00Z'))).toBe('2026-03-10');
  });

  it('Indian financial year flips on 1 April clinic time', () => {
    expect(fiscalYear(new Date('2026-03-31T18:00:00Z'), 'Asia/Kolkata')).toBe('2025-26'); // 23:30 IST, 31 Mar
    expect(fiscalYear(new Date('2026-03-31T18:30:00Z'), 'Asia/Kolkata')).toBe('2026-27'); // 00:00 IST, 1 Apr
  });

  it('date arithmetic and weekday', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(weekdayOf('2026-12-09')).toBe(3); // Wednesday
    expect(hhmmToMinutes('24:00')).toBe(1440);
    expect(minutesToHHMM(615)).toBe('10:15');
  });
});

describe('money', () => {
  it('uses integer paise (no float drift)', () => {
    expect(toPaise(0.1) + toPaise(0.2)).toBe(30);
    expect(paiseToDecimalString(toPaise(0.1) * 3)).toBe('0.30');
    expect(paiseToDecimalString(123456)).toBe('1234.56');
    expect(paiseToDecimalString(5)).toBe('0.05');
  });
});
