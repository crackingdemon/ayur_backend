import type { RequestContext } from '../auth/context';
import { canAccessFacility } from '../auth/context';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/errors';
import type { TenantTx } from '../lib/tenantDb';
import { addDays, hhmmToMinutes, isTimeString, minutesToHHMM, todayInZone, weekdayOf, zonedParts, zonedToUtc } from '../lib/time';

/**
 * Online booking hours per branch: WHEN patients may ask for a visit through
 * the public booking page. One module decides open days and slots, so the
 * public page and the request check can never disagree.
 *
 * A slot is held by every pending online request for it and by every
 * appointment (not cancelled) at that branch that overlaps it. Once a slot has
 * as many holders as the branch allows (`capacity`, default 1) it is no longer
 * offered. Dismissing the request or cancelling the appointment frees it.
 *
 * A branch without hours keeps the simple behaviour: patients suggest any day
 * and time (closed dates still apply). Requests are still only requests; staff
 * confirm them as appointments.
 */

export const MAX_DAYS_AHEAD = 180;
export const SLOT_CHOICES = [10, 15, 20, 30, 45, 60, 90, 120] as const;
export const MAX_SLOT_CAPACITY = 10;
const MAX_CLOSURE_DAYS = 366;
const MAX_CLOSURE_START_AHEAD = 730;

export interface BranchRules {
  slotMinutes: number;
  /** Patients one slot can hold. */
  capacity: number;
  hours: { dayOfWeek: number; startMinute: number; endMinute: number }[];
  closures: { startDate: string; endDate: string }[];
}

export interface ClinicNow {
  today: string;
  /** Minutes after midnight, clinic time. */
  minute: number;
}

export function clinicNow(timeZone: string, now: Date = new Date()): ClinicNow {
  const p = zonedParts(now, timeZone);
  return { today: todayInZone(timeZone, now), minute: p.hour * 60 + p.minute };
}

export const hasFixedHours = (r: BranchRules) => r.hours.length > 0;

export const isClosedOn = (r: BranchRules, date: string) => r.closures.some((c) => c.startDate <= date && date <= c.endDate);

// ── What holds time ──────────────────────────────────────────────────────────

/** Time taken on one clinic day, minutes after midnight, [start, end). */
export interface Busy {
  start: number;
  end: number;
  kind: 'request' | 'appointment';
}

/** Rows that hold time: pending online requests and appointments that are not cancelled. */
export interface HoldingRows {
  requests: { facilityId: string | null; preferredDate: string | null; preferredTime: string | null }[];
  visits: { facilityId: string | null; date: Date; duration: number }[];
}

/** Request filter: pending requests asking for a time between `from` and `to`. */
export const holdingRequestWhere = (from: string, to: string) => ({
  status: 'New',
  preferredDate: { gte: from, lte: to },
  preferredTime: { not: null },
});

/** Visit filter: appointments that are not cancelled and may touch clinic days `from`…`to` (24 h look-back covers long visits). */
export const holdingVisitWhere = (from: string, to: string, timeZone: string) => ({
  status: { not: 'Cancelled' },
  date: {
    gte: new Date(zonedToUtc(from, '00:00', timeZone).getTime() - 24 * 3600 * 1000),
    lt: zonedToUtc(addDays(to, 1), '00:00', timeZone),
  },
});

/**
 * Busy time per branch and clinic day. A pending request holds the slot that
 * contains its time; an appointment holds everything it overlaps (also past
 * midnight).
 */
export function busyByBranch(rows: HoldingRows, timeZone: string): Map<string, Map<string, Busy[]>> {
  const out = new Map<string, Map<string, Busy[]>>();
  const add = (facilityId: string, date: string, b: Busy) => {
    let days = out.get(facilityId);
    if (!days) out.set(facilityId, (days = new Map()));
    const list = days.get(date);
    if (list) list.push(b);
    else days.set(date, [b]);
  };
  for (const r of rows.requests) {
    if (!r.facilityId || !r.preferredDate || !r.preferredTime || !isTimeString(r.preferredTime)) continue;
    const t = hhmmToMinutes(r.preferredTime);
    add(r.facilityId, r.preferredDate, { start: t, end: t + 1, kind: 'request' });
  }
  for (const v of rows.visits) {
    if (!v.facilityId) continue;
    const p = zonedParts(v.date, timeZone);
    let date = todayInZone(timeZone, v.date);
    let start = p.hour * 60 + p.minute;
    let left = Math.max(1, v.duration);
    for (let guard = 0; left > 0 && guard < 3; guard++) {
      const end = Math.min(1440, start + left);
      add(v.facilityId, date, { start, end, kind: 'appointment' });
      left -= end - start;
      date = addDays(date, 1);
      start = 0;
    }
  }
  return out;
}

const holdersOf = (busy: Busy[] | undefined, start: number, end: number) => (busy ?? []).filter((b) => b.start < end && start < b.end);

/** Every slot start (minutes) of the branch's hours on `date`, ignoring closures and the clock. */
function slotStarts(r: BranchRules, date: string): number[] {
  const day = weekdayOf(date);
  const starts = new Set<number>();
  for (const h of r.hours) {
    if (h.dayOfWeek !== day) continue;
    for (let t = h.startMinute; t + r.slotMinutes <= h.endMinute; t += r.slotMinutes) starts.add(t);
  }
  return [...starts].sort((a, b) => a - b);
}

const isPast = (date: string, t: number, now: ClinicNow) => date < now.today || (date === now.today && t <= now.minute);

/**
 * Slot start times ("HH:mm") a patient can choose on `date`: inside the hours,
 * not started yet, the day not closed, and (when `busy` is given) not full.
 */
export function slotsOn(r: BranchRules, date: string, now: ClinicNow, busy?: Busy[]): string[] {
  if (date < now.today || date > addDays(now.today, MAX_DAYS_AHEAD) || isClosedOn(r, date)) return [];
  return slotStarts(r, date)
    .filter((t) => !isPast(date, t, now))
    .filter((t) => holdersOf(busy, t, t + r.slotMinutes).length < r.capacity)
    .map(minutesToHHMM);
}

/** Dates (today … +MAX_DAYS_AHEAD) that still have at least one free slot. */
export function openDates(r: BranchRules, now: ClinicNow, busy?: Map<string, Busy[]>): string[] {
  const dates: string[] = [];
  for (let i = 0; i <= MAX_DAYS_AHEAD; i++) {
    const d = addDays(now.today, i);
    if (slotsOn(r, d, now, busy?.get(d)).length) dates.push(d);
  }
  return dates;
}

/** Checks a patient's requested day and time against the branch rules (hours, closed days, clock). */
export function assertRequestFits(r: BranchRules, date: string | undefined, time: string | undefined, now: ClinicNow) {
  if (date && isClosedOn(r, date)) {
    throw new BadRequestError('The clinic is not taking requests on that day. Please choose another day.', 'DAY_CLOSED');
  }
  if (!hasFixedHours(r)) return;
  if (!date || !time) throw new BadRequestError('Please choose a day and a time slot.', 'SLOT_REQUIRED');
  const slots = slotsOn(r, date, now);
  if (slots.length === 0) {
    throw new BadRequestError('The clinic is not taking requests on that day. Please choose another day.', 'DAY_CLOSED');
  }
  if (!slots.includes(time)) {
    throw new BadRequestError('That time is not available. Please choose one of the listed times.', 'SLOT_UNAVAILABLE');
  }
}

/** The slot must still have room. Call inside the slot lock (see `slotLockKey`). */
export function assertSlotFree(r: BranchRules, date: string, time: string, now: ClinicNow, busy: Busy[] | undefined) {
  if (!slotsOn(r, date, now, busy).includes(time)) {
    throw new ConflictError('Sorry, someone has just taken that time. Please choose another time.', 'SLOT_TAKEN');
  }
}

/**
 * Advisory-lock key for one branch-day: public requests for the day and staff
 * bookings on it take it, so two people can never both get the last place.
 */
export const slotLockKey = (organizationId: string, facilityId: string, date: string) => `online-slot:${organizationId}:${facilityId}:${date}`;

export interface BoardSlot {
  start: string;
  end: string;
  requests: number;
  appointments: number;
  /** Places still open to patients (0 when full or already started). */
  free: number;
  past: boolean;
}

/** Every slot of one day with what holds it: the staff view of the public page. */
export function dayBoard(r: BranchRules, date: string, now: ClinicNow, busy?: Busy[]): { closed: boolean; slots: BoardSlot[] } {
  if (isClosedOn(r, date)) return { closed: true, slots: [] };
  return {
    closed: false,
    slots: slotStarts(r, date).map((t) => {
      const held = holdersOf(busy, t, t + r.slotMinutes);
      const requests = held.filter((b) => b.kind === 'request').length;
      const past = isPast(date, t, now);
      return {
        start: minutesToHHMM(t),
        end: minutesToHHMM(t + r.slotMinutes),
        requests,
        appointments: held.length - requests,
        free: past ? 0 : Math.max(0, r.capacity - held.length),
        past,
      };
    }),
  };
}

/** Busy time of `facilityIds` between two clinic days, read through the clinic-scoped client. */
async function scopedBusy(db: TenantTx, facilityIds: string[], from: string, to: string, timeZone: string) {
  if (facilityIds.length === 0) return new Map<string, Map<string, Busy[]>>();
  const [requests, visits] = await Promise.all([
    db.bookingRequest.findMany({
      where: { facilityId: { in: facilityIds }, ...holdingRequestWhere(from, to) },
      select: { facilityId: true, preferredDate: true, preferredTime: true },
    }),
    db.visit.findMany({
      where: { facilityId: { in: facilityIds }, ...holdingVisitWhere(from, to, timeZone) },
      select: { facilityId: true, date: true, duration: true },
    }),
  ]);
  return busyByBranch({ requests, visits }, timeZone);
}

// ── Staff: settings page ─────────────────────────────────────────────────────

/** Organization is not a scoped row model (it IS the clinic): read it through the member relation. */
async function clinicSlug(ctx: RequestContext) {
  const member = await ctx.db.organizationMember.findUnique({
    where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
    select: { organization: { select: { slug: true } } },
  });
  if (!member) throw new NotFoundError('Clinic');
  return member.organization.slug;
}

async function branchOrThrow(ctx: RequestContext, facilityId: string) {
  const facility = await ctx.db.facility.findUnique({ where: { id: facilityId } });
  if (!facility || !canAccessFacility(ctx, facilityId)) throw new NotFoundError('Branch');
  return facility;
}

export async function getSettings(ctx: RequestContext) {
  const slug = await clinicSlug(ctx);
  const now = clinicNow(ctx.timezone);
  const branches = await ctx.db.facility.findMany({
    where: ctx.allFacilities ? {} : { id: { in: ctx.accessibleFacilityIds } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, address: true, onlineBooking: true, onlineSlotMinutes: true, onlineSlotCapacity: true },
  });
  const ids = branches.map((b) => b.id);
  const [hours, closures] = await Promise.all([
    ctx.db.onlineBookingHours.findMany({ where: { facilityId: { in: ids } }, orderBy: [{ dayOfWeek: 'asc' }, { startMinute: 'asc' }] }),
    ctx.db.onlineBookingClosure.findMany({ where: { facilityId: { in: ids }, endDate: { gte: now.today } }, orderBy: { startDate: 'asc' } }),
  ]);
  const withHours = ids.filter((id) => hours.some((h) => h.facilityId === id));
  const busy = await scopedBusy(ctx.db, withHours, now.today, addDays(now.today, MAX_DAYS_AHEAD), ctx.timezone);

  return {
    slug,
    timezone: ctx.timezone,
    today: now.today,
    slotChoices: SLOT_CHOICES,
    maxCapacity: MAX_SLOT_CAPACITY,
    branches: branches.map((b) => {
      const own = hours.filter((h) => h.facilityId === b.id);
      const shut = closures.filter((c) => c.facilityId === b.id);
      const rules: BranchRules = { slotMinutes: b.onlineSlotMinutes, capacity: b.onlineSlotCapacity, hours: own, closures: shut };
      return {
        id: b.id,
        name: b.name,
        address: b.address,
        onlineBooking: b.onlineBooking,
        slotMinutes: b.onlineSlotMinutes,
        capacity: b.onlineSlotCapacity,
        hours: own.map((h) => ({ dayOfWeek: h.dayOfWeek, start: minutesToHHMM(h.startMinute), end: minutesToHHMM(h.endMinute) })),
        closures: shut.map((c) => ({ id: c.id, startDate: c.startDate, endDate: c.endDate, reason: c.reason })),
        /** Next days with a free slot, as patients will see them (null = no fixed hours: any day). */
        nextOpenDates: hasFixedHours(rules) ? openDates(rules, now, busy.get(b.id)).slice(0, 7) : null,
      };
    }),
  };
}

export interface BranchBookingUpdate {
  onlineBooking?: boolean;
  slotMinutes?: number;
  capacity?: number;
  hours?: { dayOfWeek: number; start: string; end: string }[];
}

export async function updateBranch(ctx: RequestContext, facilityId: string, input: BranchBookingUpdate) {
  const facility = await branchOrThrow(ctx, facilityId);
  const slotMinutes = input.slotMinutes ?? facility.onlineSlotMinutes;
  const capacity = input.capacity ?? facility.onlineSlotCapacity;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_SLOT_CAPACITY) {
    throw new BadRequestError(`Patients per slot must be between 1 and ${MAX_SLOT_CAPACITY}.`, 'BAD_CAPACITY');
  }

  const rows = input.hours
    ? input.hours.map((h) => ({ dayOfWeek: h.dayOfWeek, startMinute: hhmmToMinutes(h.start), endMinute: hhmmToMinutes(h.end) }))
    : (await ctx.db.onlineBookingHours.findMany({ where: { facilityId } })).map((h) => ({
        dayOfWeek: h.dayOfWeek,
        startMinute: h.startMinute,
        endMinute: h.endMinute,
      }));
  for (const r of rows) {
    if (r.startMinute >= r.endMinute) throw new BadRequestError('Each time block must end after it starts.', 'BAD_HOURS');
    if (r.endMinute - r.startMinute < slotMinutes) {
      throw new BadRequestError(`A time block is shorter than one ${slotMinutes}-minute slot.`, 'BAD_HOURS');
    }
  }
  for (let day = 0; day < 7; day++) {
    const sameDay = rows.filter((r) => r.dayOfWeek === day).sort((a, b) => a.startMinute - b.startMinute);
    for (let i = 1; i < sameDay.length; i++) {
      if (sameDay[i].startMinute < sameDay[i - 1].endMinute) {
        throw new BadRequestError('Two time blocks on the same day overlap.', 'BAD_HOURS');
      }
    }
  }

  await ctx.db.$transaction(async (tx) => {
    const before = await tx.onlineBookingHours.findMany({ where: { facilityId }, orderBy: [{ dayOfWeek: 'asc' }, { startMinute: 'asc' }] });
    await tx.facility.update({
      where: { id: facilityId },
      data: {
        ...(input.onlineBooking === undefined ? {} : { onlineBooking: input.onlineBooking }),
        onlineSlotMinutes: slotMinutes,
        onlineSlotCapacity: capacity,
      },
    });
    if (input.hours) {
      await tx.onlineBookingHours.deleteMany({ where: { facilityId } });
      if (rows.length) {
        await tx.onlineBookingHours.createMany({ data: rows.map((r) => ({ ...r, facilityId, organizationId: ctx.organizationId })) });
      }
    }
    const show = (list: { dayOfWeek: number; startMinute: number; endMinute: number }[]) =>
      list.map((h) => `${h.dayOfWeek} ${minutesToHHMM(h.startMinute)}-${minutesToHHMM(h.endMinute)}`);
    await audit(
      ctx,
      {
        action: 'online-booking.update',
        entityType: 'Facility',
        entityId: facilityId,
        facilityId,
        changes: {
          before: { onlineBooking: facility.onlineBooking, slotMinutes: facility.onlineSlotMinutes, capacity: facility.onlineSlotCapacity, hours: show(before) },
          after: { onlineBooking: input.onlineBooking ?? facility.onlineBooking, slotMinutes, capacity, hours: show(input.hours ? rows : before) },
        },
      },
      tx,
    );
  });
  return (await getSettings(ctx)).branches.find((b) => b.id === facilityId);
}

/** One day of a branch, slot by slot: what is free, held by an online request, or taken by an appointment. */
export async function getDayBoard(ctx: RequestContext, facilityId: string, date: string) {
  const facility = await branchOrThrow(ctx, facilityId);
  const now = clinicNow(ctx.timezone);
  const [hours, closures] = await Promise.all([
    ctx.db.onlineBookingHours.findMany({ where: { facilityId, dayOfWeek: weekdayOf(date) } }),
    ctx.db.onlineBookingClosure.findMany({ where: { facilityId, startDate: { lte: date }, endDate: { gte: date } } }),
  ]);
  const rules: BranchRules = { slotMinutes: facility.onlineSlotMinutes, capacity: facility.onlineSlotCapacity, hours, closures };
  const busy = await scopedBusy(ctx.db, [facilityId], date, date, ctx.timezone);
  return {
    date,
    slotMinutes: rules.slotMinutes,
    capacity: rules.capacity,
    ...dayBoard(rules, date, now, busy.get(facilityId)?.get(date)),
  };
}

const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

export async function addClosure(ctx: RequestContext, facilityId: string, input: { startDate: string; endDate: string; reason?: string }) {
  await branchOrThrow(ctx, facilityId);
  const { today } = clinicNow(ctx.timezone);
  if (input.endDate < input.startDate) throw new BadRequestError('The last day is before the first day.', 'BAD_DATES');
  if (input.endDate < today) throw new BadRequestError('Those days are already over.', 'BAD_DATES');
  if (input.startDate > addDays(today, MAX_CLOSURE_START_AHEAD)) throw new BadRequestError('Choose dates within the next two years.', 'BAD_DATES');
  if (dayNumber(input.endDate) - dayNumber(input.startDate) + 1 > MAX_CLOSURE_DAYS) {
    throw new BadRequestError('One closed period can be at most a year long.', 'BAD_DATES');
  }

  return ctx.db.$transaction(async (tx) => {
    const closure = await tx.onlineBookingClosure.create({
      data: {
        organizationId: ctx.organizationId,
        facilityId,
        startDate: input.startDate,
        endDate: input.endDate,
        reason: input.reason ?? null,
        createdById: ctx.userId,
      },
    });
    await audit(
      ctx,
      {
        action: 'online-booking.closure_add',
        entityType: 'OnlineBookingClosure',
        entityId: closure.id,
        facilityId,
        changes: { after: { startDate: input.startDate, endDate: input.endDate, reason: input.reason ?? null } },
      },
      tx,
    );
    return { id: closure.id, startDate: closure.startDate, endDate: closure.endDate, reason: closure.reason };
  });
}

export async function deleteClosure(ctx: RequestContext, closureId: string) {
  const closure = await ctx.db.onlineBookingClosure.findUnique({ where: { id: closureId } });
  if (!closure || !canAccessFacility(ctx, closure.facilityId)) throw new NotFoundError('Closed period');
  await ctx.db.$transaction(async (tx) => {
    await tx.onlineBookingClosure.delete({ where: { id: closureId } });
    await audit(
      ctx,
      {
        action: 'online-booking.closure_remove',
        entityType: 'OnlineBookingClosure',
        entityId: closureId,
        facilityId: closure.facilityId,
        changes: { before: { startDate: closure.startDate, endDate: closure.endDate, reason: closure.reason } },
      },
      tx,
    );
  });
  return { success: true };
}
