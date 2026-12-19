import type { UserRole, MemberStatus } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { hasPermission } from '../auth/context';
import { prisma } from '../lib/prisma';
import { audit, diffFields } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { paiseToDecimalString, toPaise } from '../lib/money';
import { addDays, hhmmToMinutes, minutesToHHMM, zonedToUtc } from '../lib/time';
import { hashPassword } from './auth.service';
import { revokeMemberSessions } from './session.service';

/**
 * Staff = OrganizationMember rows of this clinic. The User table is global
 * (one login can belong to several clinics), so the few User reads/writes here
 * use the base client and are always paired with a membership of THIS clinic.
 */

async function getMemberOrThrow(ctx: RequestContext, userId: string) {
  const member = await ctx.db.organizationMember.findUnique({
    where: { userId_organizationId: { userId, organizationId: ctx.organizationId } },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  if (!member) throw new NotFoundError('Staff member');
  return member;
}

async function assertFacilitiesInClinic(ctx: RequestContext, facilityIds: string[]) {
  if (facilityIds.length === 0) return;
  const unique = [...new Set(facilityIds)];
  const found = await ctx.db.facility.count({ where: { id: { in: unique } } });
  if (found !== unique.length) throw new BadRequestError('One or more branches do not belong to this clinic.', 'INVALID_FACILITY');
}

async function clinicFacilityIds(ctx: RequestContext): Promise<string[]> {
  const rows = await ctx.db.facility.findMany({ select: { id: true }, orderBy: { createdAt: 'asc' } });
  return rows.map((r) => r.id);
}

function shapeMember(
  m: {
    userId: string;
    role: UserRole;
    status: MemberStatus;
    isClinician: boolean;
    registrationNumber: string | null;
    specialization: string | null;
    consultationFee: unknown;
    meetingLink: string | null;
    user: { name: string; email: string };
  },
  facilityIds: string[],
) {
  return {
    id: m.userId,
    name: m.user.name,
    email: m.user.email,
    role: m.role,
    status: m.status,
    isClinician: m.isClinician,
    registrationNumber: m.registrationNumber,
    specialization: m.specialization,
    consultationFee: m.consultationFee,
    meetingLink: m.meetingLink,
    allFacilities: m.role === 'ADMIN',
    facilityAccess: facilityIds.map((facilityId) => ({ facilityId })),
  };
}

export async function listStaff(ctx: RequestContext) {
  const [members, allFacilityIds] = await Promise.all([
    ctx.db.organizationMember.findMany({
      include: {
        user: { select: { name: true, email: true } },
        facilityAccess: { select: { facilityId: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    clinicFacilityIds(ctx),
  ]);
  return members.map((m) => shapeMember(m, m.role === 'ADMIN' ? allFacilityIds : m.facilityAccess.map((a) => a.facilityId)));
}

/** Active clinicians that can be assigned patients, with the branches they work at. */
export async function listClinicians(ctx: RequestContext) {
  const [members, allFacilityIds] = await Promise.all([
    ctx.db.organizationMember.findMany({
      where: { isClinician: true, status: 'ACTIVE' },
      include: {
        user: { select: { name: true, email: true } },
        facilityAccess: { select: { facilityId: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    clinicFacilityIds(ctx),
  ]);
  return members.map((m) => shapeMember(m, m.role === 'ADMIN' ? allFacilityIds : m.facilityAccess.map((a) => a.facilityId)));
}

export interface CreateStaffInput {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  facilityIds?: string[];
  isClinician?: boolean;
  registrationNumber?: string;
  specialization?: string;
  consultationFee?: number;
}

export async function createStaff(ctx: RequestContext, input: CreateStaffInput) {
  const facilityIds = input.facilityIds ?? [];
  await assertFacilitiesInClinic(ctx, facilityIds);
  const isClinician = input.isClinician ?? input.role === 'DOCTOR';

  // User is global: an existing login (e.g. a visiting doctor) is ADDED to this
  // clinic instead of failing. Their password and name are not touched.
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    const already = await ctx.db.organizationMember.findUnique({
      where: { userId_organizationId: { userId: existing.id, organizationId: ctx.organizationId } },
    });
    if (already) throw new ConflictError('This person is already a member of your clinic.', 'ALREADY_MEMBER');
  }
  const passwordHash = existing ? null : await hashPassword(input.password);

  const result = await prisma.$transaction(async (tx) => {
    const user = existing ?? (await tx.user.create({ data: { name: input.name, email: input.email, passwordHash: passwordHash! } }));
    const member = await tx.organizationMember.create({
      data: {
        userId: user.id,
        organizationId: ctx.organizationId,
        role: input.role,
        isClinician,
        registrationNumber: input.registrationNumber ?? null,
        specialization: input.specialization ?? null,
        consultationFee: input.consultationFee === undefined ? null : paiseToDecimalString(toPaise(input.consultationFee)),
      },
      include: { user: { select: { name: true, email: true } } },
    });
    if (facilityIds.length) {
      await tx.userFacilityAccess.createMany({
        data: [...new Set(facilityIds)].map((facilityId) => ({ userId: user.id, facilityId, organizationId: ctx.organizationId })),
      });
    }
    await tx.auditLog.create({
      data: {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        action: existing ? 'staff.add_existing_user' : 'staff.create',
        entityType: 'OrganizationMember',
        entityId: user.id,
        changes: { after: { role: input.role, isClinician, facilityIds } },
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        requestId: ctx.requestId,
      },
    });
    return member;
  });

  const allFacilityIds = result.role === 'ADMIN' ? await clinicFacilityIds(ctx) : facilityIds;
  return { ...shapeMember(result, allFacilityIds), existingUser: Boolean(existing) };
}

export interface UpdateStaffInput {
  role?: UserRole;
  status?: MemberStatus;
  isClinician?: boolean;
  registrationNumber?: string | null;
  specialization?: string | null;
  consultationFee?: number | null;
  meetingLink?: string | null;
}

export async function updateStaff(ctx: RequestContext, userId: string, input: UpdateStaffInput) {
  const member = await getMemberOrThrow(ctx, userId);

  if (userId === ctx.userId && input.status === 'SUSPENDED') {
    throw new BadRequestError('You cannot suspend yourself.', 'SELF_SUSPEND');
  }

  const losesAdmin =
    member.role === 'ADMIN' &&
    member.status === 'ACTIVE' &&
    ((input.role !== undefined && input.role !== 'ADMIN') || input.status === 'SUSPENDED');
  if (losesAdmin) {
    const otherAdmins = await ctx.db.organizationMember.count({
      where: { role: 'ADMIN', status: 'ACTIVE', userId: { not: userId } },
    });
    if (otherAdmins === 0) {
      throw new ConflictError('A clinic must keep at least one active admin.', 'LAST_ADMIN');
    }
  }

  const data = {
    ...(input.role !== undefined && { role: input.role }),
    ...(input.status !== undefined && { status: input.status }),
    ...(input.isClinician !== undefined && { isClinician: input.isClinician }),
    ...(input.registrationNumber !== undefined && { registrationNumber: input.registrationNumber }),
    ...(input.specialization !== undefined && { specialization: input.specialization }),
    ...(input.consultationFee !== undefined && {
      consultationFee: input.consultationFee === null ? null : paiseToDecimalString(toPaise(input.consultationFee)),
    }),
    ...(input.meetingLink !== undefined && { meetingLink: input.meetingLink }),
  };

  const updated = await ctx.db.$transaction(async (tx) => {
    const row = await tx.organizationMember.update({
      where: { userId_organizationId: { userId, organizationId: ctx.organizationId } },
      data,
      include: { user: { select: { name: true, email: true } }, facilityAccess: { select: { facilityId: true } } },
    });
    await audit(
      ctx,
      {
        action: input.status === 'SUSPENDED' ? 'staff.suspend' : input.status === 'ACTIVE' && member.status !== 'ACTIVE' ? 'staff.reactivate' : 'staff.update',
        entityType: 'OrganizationMember',
        entityId: userId,
        changes: diffFields(member as unknown as Record<string, unknown>, data as Record<string, unknown>, [
          'role',
          'status',
          'isClinician',
          'registrationNumber',
          'specialization',
          'consultationFee',
          'meetingLink',
        ]),
      },
      tx,
    );
    return row;
  });

  // Suspension takes effect immediately on every device.
  if (input.status === 'SUSPENDED') await revokeMemberSessions(userId, ctx.organizationId);

  const facilityIds = updated.role === 'ADMIN' ? await clinicFacilityIds(ctx) : updated.facilityAccess.map((a) => a.facilityId);
  return shapeMember(updated, facilityIds);
}

export async function setFacilityAccess(ctx: RequestContext, userId: string, facilityId: string, grant: boolean) {
  await getMemberOrThrow(ctx, userId);
  const facility = await ctx.db.facility.findUnique({ where: { id: facilityId } });
  if (!facility) throw new NotFoundError('Branch');

  await ctx.db.$transaction(async (tx) => {
    if (grant) {
      await tx.userFacilityAccess.upsert({
        where: { userId_facilityId: { userId, facilityId } },
        create: { organizationId: ctx.organizationId, userId, facilityId },
        update: {},
      });
    } else {
      await tx.userFacilityAccess.deleteMany({ where: { userId, facilityId } });
    }
    await audit(
      ctx,
      { action: grant ? 'staff.facility_grant' : 'staff.facility_revoke', entityType: 'OrganizationMember', entityId: userId, facilityId },
      tx,
    );
  });
}

// ── Schedules & leave ────────────────────────────────────────────────────────

function assertCanManageSchedule(ctx: RequestContext, userId: string) {
  if (ctx.userId !== userId && !hasPermission(ctx, 'schedule:manage')) {
    throw new ForbiddenError('Only an admin can change another person\'s schedule.');
  }
}

async function getClinicianOrThrow(ctx: RequestContext, userId: string) {
  const member = await getMemberOrThrow(ctx, userId);
  if (!member.isClinician) throw new BadRequestError(`${member.user.name} is not set up as a clinician.`, 'NOT_CLINICIAN');
  return member;
}

export async function getSchedule(ctx: RequestContext, userId: string) {
  await getMemberOrThrow(ctx, userId);
  const [schedules, leaves] = await Promise.all([
    ctx.db.doctorSchedule.findMany({ where: { userId }, orderBy: [{ facilityId: 'asc' }, { dayOfWeek: 'asc' }, { startMinute: 'asc' }] }),
    ctx.db.doctorLeave.findMany({ where: { userId, endAt: { gt: new Date() } }, orderBy: { startAt: 'asc' } }),
  ]);
  return {
    schedules: schedules.map((s) => ({
      id: s.id,
      facilityId: s.facilityId,
      dayOfWeek: s.dayOfWeek,
      start: minutesToHHMM(s.startMinute),
      end: minutesToHHMM(s.endMinute),
    })),
    leaves: leaves.map((l) => ({ id: l.id, startAt: l.startAt, endAt: l.endAt, reason: l.reason })),
  };
}

export interface ScheduleBlock {
  dayOfWeek: number;
  start: string;
  end: string;
}

export async function setSchedule(ctx: RequestContext, userId: string, facilityId: string, blocks: ScheduleBlock[]) {
  assertCanManageSchedule(ctx, userId);
  const member = await getClinicianOrThrow(ctx, userId);
  const facility = await ctx.db.facility.findUnique({ where: { id: facilityId } });
  if (!facility) throw new NotFoundError('Branch');
  if (member.role !== 'ADMIN') {
    const access = await ctx.db.userFacilityAccess.findUnique({ where: { userId_facilityId: { userId, facilityId } } });
    if (!access) throw new BadRequestError(`${member.user.name} does not work at ${facility.name}. Give branch access first.`, 'NO_BRANCH_ACCESS');
  }

  const rows = blocks.map((b) => ({ dayOfWeek: b.dayOfWeek, startMinute: hhmmToMinutes(b.start), endMinute: hhmmToMinutes(b.end) }));
  for (const r of rows) {
    if (r.startMinute >= r.endMinute) throw new BadRequestError('Each block must end after it starts.', 'BAD_SCHEDULE');
  }
  for (let day = 0; day < 7; day++) {
    const sameDay = rows.filter((r) => r.dayOfWeek === day).sort((a, b) => a.startMinute - b.startMinute);
    for (let i = 1; i < sameDay.length; i++) {
      if (sameDay[i].startMinute < sameDay[i - 1].endMinute) {
        throw new BadRequestError('Schedule blocks on the same day overlap.', 'BAD_SCHEDULE');
      }
    }
  }

  await ctx.db.$transaction(async (tx) => {
    const before = await tx.doctorSchedule.findMany({ where: { userId, facilityId } });
    await tx.doctorSchedule.deleteMany({ where: { userId, facilityId } });
    if (rows.length) {
      await tx.doctorSchedule.createMany({ data: rows.map((r) => ({ ...r, userId, facilityId, organizationId: ctx.organizationId })) });
    }
    await audit(
      ctx,
      {
        action: 'schedule.update',
        entityType: 'DoctorSchedule',
        entityId: userId,
        facilityId,
        changes: {
          before: before.map((b) => ({ dayOfWeek: b.dayOfWeek, start: minutesToHHMM(b.startMinute), end: minutesToHHMM(b.endMinute) })),
          after: blocks,
        },
      },
      tx,
    );
  });
  return getSchedule(ctx, userId);
}

export async function addLeave(ctx: RequestContext, userId: string, input: { startDate: string; endDate: string; reason?: string }) {
  assertCanManageSchedule(ctx, userId);
  await getClinicianOrThrow(ctx, userId);
  if (input.endDate < input.startDate) throw new BadRequestError('Leave must end on or after its start date.', 'BAD_LEAVE');

  const startAt = zonedToUtc(input.startDate, '00:00', ctx.timezone);
  const endAt = zonedToUtc(addDays(input.endDate, 1), '00:00', ctx.timezone);
  if (endAt.getTime() - startAt.getTime() > 366 * 24 * 3600 * 1000) {
    throw new BadRequestError('Leave cannot be longer than a year.', 'BAD_LEAVE');
  }

  const leave = await ctx.db.$transaction(async (tx) => {
    const created = await tx.doctorLeave.create({
      data: { organizationId: ctx.organizationId, userId, startAt, endAt, reason: input.reason ?? null, createdById: ctx.userId },
    });
    await audit(ctx, { action: 'leave.create', entityType: 'DoctorLeave', entityId: created.id, changes: { after: input } }, tx);
    return created;
  });

  // Appointments that now need a different doctor (UI offers to reassign them).
  const conflicts = await ctx.db.visit.findMany({
    where: { doctorId: userId, date: { gte: startAt, lt: endAt }, status: { in: ['Scheduled', 'Waiting'] } },
    select: { id: true, date: true, duration: true, patient: { select: { id: true, name: true } } },
    orderBy: { date: 'asc' },
  });
  return { leave, conflictingAppointments: conflicts };
}

export async function deleteLeave(ctx: RequestContext, userId: string, leaveId: string) {
  assertCanManageSchedule(ctx, userId);
  await ctx.db.$transaction(async (tx) => {
    const result = await tx.doctorLeave.deleteMany({ where: { id: leaveId, userId } });
    if (result.count === 0) throw new NotFoundError('Leave');
    await audit(ctx, { action: 'leave.delete', entityType: 'DoctorLeave', entityId: leaveId }, tx);
  });
}
