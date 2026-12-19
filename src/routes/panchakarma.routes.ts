import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { clearableText, idSchema, optionalText, parse, requiredText, strictObject } from '../lib/http';
import { rupeesSchema } from '../lib/money';
import { isDateString } from '../lib/time';
import * as panchakarmaService from '../services/panchakarma.service';
import * as sessionService from '../services/panchakarmaSession.service';
import * as setupService from '../services/therapySetup.service';

const MAX = panchakarmaService.MAX_DAYS;
const dayNumber = z.number().int().min(1).max(MAX);
const date = z.string().refine(isDateString, 'Use YYYY-MM-DD');
const minutes = z.number().int().min(5, 'At least 5 minutes').max(480, 'At most 8 hours');

/** A therapy in a day's plan: from the therapy list, or typed by name. */
const sessionSpec = strictObject({
  therapyId: idSchema.optional(),
  name: optionalText(120),
  durationMinutes: minutes.optional(),
  material: clearableText(300),
});
const dayPlans = z
  .array(
    strictObject({
      dayNumber,
      plan: z.string().max(2000).nullable().optional(),
      sessions: z.array(sessionSpec).max(panchakarmaService.MAX_SESSIONS_PER_DAY).optional(),
    }),
  )
  .max(MAX);

const optionalRef = z.union([idSchema, z.null()]).optional();
const scheduleFields = {
  startMinute: z.number().int().min(0).max(1439).nullable().optional(),
  durationMinutes: minutes.optional(),
  therapistId: optionalRef,
  assistantId: optionalRef,
  roomId: optionalRef,
  material: clearableText(300),
  force: z.boolean().optional(),
};
const bp = z
  .union([z.string().trim().regex(/^\d{2,3}\/\d{2,3}$/, 'Write blood pressure like 120/80'), z.literal(''), z.null()])
  .optional()
  .transform((v) => (v === '' ? null : v));
const pulse = z.number().int().min(20, 'Pulse looks wrong').max(250, 'Pulse looks wrong').nullable().optional();
const recordFields = {
  bpBefore: bp,
  bpAfter: bp,
  pulseBefore: pulse,
  pulseAfter: pulse,
  weightKg: z
    .number()
    .min(1)
    .max(400)
    .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'At most 2 decimals')
    .nullable()
    .optional(),
  doseMl: z.number().int().min(0).max(5000).nullable().optional(),
  vegaCount: z.number().int().min(0).max(100).nullable().optional(),
  observations: clearableText(2000),
  reaction: clearableText(1000),
};
const addSessionSchema = strictObject({ ...sessionSpec.shape, ...scheduleFields });
const updateSessionSchema = strictObject({ ...scheduleFields, ...recordFields });
const sessionStatusSchema = strictObject({ status: z.enum(sessionService.SESSION_STATUSES), ...recordFields });

const therapySchema = strictObject({
  name: requiredText(120),
  phase: z.enum(setupService.THERAPY_PHASES),
  durationMinutes: minutes,
  price: rupeesSchema.nullable().optional(),
  material: clearableText(300),
  description: clearableText(1000),
});
const therapistSchema = strictObject({
  name: requiredText(120),
  gender: z.enum(setupService.STAFF_GENDERS),
  phone: clearableText(20),
  facilityId: z.union([idSchema, z.null()]).optional(),
});
const roomSchema = strictObject({ name: requiredText(80), facilityId: idSchema });
const setupQuery = z.object({ includeArchived: z.enum(['true', 'false']).optional(), facilityId: idSchema.optional() });
const scheduleQuery = z.object({ date, facilityId: idSchema.optional() });

/** list / create / update / archive / restore for one kind of setup entry (registered before /:id). */
function setupRoutes<I>(
  path: string,
  schema: z.ZodType<I>,
  svc: {
    list: (ctx: ReturnType<typeof getCtx>, q: { includeArchived?: boolean; facilityId?: string }) => Promise<unknown>;
    create: (ctx: ReturnType<typeof getCtx>, input: I) => Promise<unknown>;
    update: (ctx: ReturnType<typeof getCtx>, id: string, input: I) => Promise<unknown>;
    setActive: (ctx: ReturnType<typeof getCtx>, id: string, active: boolean) => Promise<unknown>;
  },
): RouteDef[] {
  return [
    {
      method: 'get',
      path,
      access: { permission: 'panchakarma:read' },
      handler: async (req, res) => {
        const q = parse(setupQuery, req.query);
        res.json(await svc.list(getCtx(req), { includeArchived: q.includeArchived === 'true', facilityId: q.facilityId }));
      },
    },
    {
      method: 'post',
      path,
      access: { permission: 'panchakarma:packages' },
      idempotent: true,
      handler: async (req, res) => {
        res.status(201).json(await svc.create(getCtx(req), parse(schema, req.body)));
      },
    },
    {
      method: 'put',
      path: `${path}/:id`,
      access: { permission: 'panchakarma:packages' },
      handler: async (req, res) => {
        res.json(await svc.update(getCtx(req), parse(idSchema, req.params.id), parse(schema, req.body)));
      },
    },
    {
      method: 'post',
      path: `${path}/:id/archive`,
      access: { permission: 'panchakarma:packages' },
      handler: async (req, res) => {
        res.json(await svc.setActive(getCtx(req), parse(idSchema, req.params.id), false));
      },
    },
    {
      method: 'post',
      path: `${path}/:id/restore`,
      access: { permission: 'panchakarma:packages' },
      handler: async (req, res) => {
        res.json(await svc.setActive(getCtx(req), parse(idSchema, req.params.id), true));
      },
    },
  ];
}

const packageSchema = strictObject({
  name: requiredText(120),
  description: clearableText(1000),
  price: rupeesSchema,
  totalDays: dayNumber,
  days: dayPlans.optional(),
});

const createSchema = strictObject({
  patientId: idSchema,
  visitId: idSchema.optional(),
  facilityId: idSchema.optional(),
  packageId: idSchema.optional(),
  name: optionalText(200),
  startDate: date.optional(),
  totalDays: dayNumber.optional(),
  price: rupeesSchema.nullable().optional(),
  days: dayPlans.optional(),
});

const updateDaySchema = strictObject({
  status: z.enum(panchakarmaService.DAY_STATUSES).optional(),
  notes: z.string().max(2000).nullable().optional(),
});

const insertDaySchema = strictObject({
  afterDayNumber: z.number().int().min(0).max(MAX),
  copyFromDayId: idSchema.optional(),
  plan: z.string().max(2000).nullable().optional(),
  force: z.boolean().optional(),
});
const dayPlanSchema = strictObject({ plan: z.string().max(2000).nullable() });
const forceSchema = strictObject({ force: z.boolean().optional() });

const reasonSchema = strictObject({ reason: optionalText(500) });

const listQuery = z.object({
  // One status or several, comma-separated (e.g. "Planned,Active" for courses still running).
  status: z
    .string()
    .transform((v) => [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(z.enum(panchakarmaService.TREATMENT_STATUSES)).min(1).max(panchakarmaService.TREATMENT_STATUSES.length))
    .optional(),
  patientId: idSchema.optional(),
  facilityId: idSchema.optional(),
});

const packagesQuery = z.object({ includeArchived: z.enum(['true', 'false']).optional() });

const routes: RouteDef[] = [
  // ── Treatment-centre setup and the daily schedule (before /:id) ──
  ...setupRoutes('/therapies', therapySchema, {
    list: setupService.listTherapies,
    create: setupService.createTherapy,
    update: setupService.updateTherapy,
    setActive: setupService.setTherapyActive,
  }),
  ...setupRoutes('/therapists', therapistSchema, {
    list: setupService.listTherapists,
    create: setupService.createTherapist,
    update: setupService.updateTherapist,
    setActive: setupService.setTherapistActive,
  }),
  ...setupRoutes('/rooms', roomSchema, {
    list: setupService.listRooms,
    create: setupService.createRoom,
    update: setupService.updateRoom,
    setActive: setupService.setRoomActive,
  }),
  {
    method: 'get',
    path: '/schedule',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      res.json(await sessionService.getSchedule(getCtx(req), parse(scheduleQuery, req.query)));
    },
  },

  // ── Packages (registered before /:id so "packages" is never read as a treatment id) ──
  {
    method: 'get',
    path: '/packages',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      const q = parse(packagesQuery, req.query);
      res.json(await panchakarmaService.listPackages(getCtx(req), { includeArchived: q.includeArchived === 'true' }));
    },
  },
  {
    method: 'get',
    path: '/packages/:id',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.getPackage(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
  {
    method: 'post',
    path: '/packages',
    access: { permission: 'panchakarma:packages' },
    idempotent: true,
    handler: async (req, res) => {
      res.status(201).json(await panchakarmaService.createPackage(getCtx(req), parse(packageSchema, req.body)));
    },
  },
  {
    method: 'put',
    path: '/packages/:id',
    access: { permission: 'panchakarma:packages' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.updatePackage(getCtx(req), parse(idSchema, req.params.id), parse(packageSchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/packages/:id/archive',
    access: { permission: 'panchakarma:packages' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.setPackageActive(getCtx(req), parse(idSchema, req.params.id), false));
    },
  },
  {
    method: 'post',
    path: '/packages/:id/restore',
    access: { permission: 'panchakarma:packages' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.setPackageActive(getCtx(req), parse(idSchema, req.params.id), true));
    },
  },

  // ── Treatments ──
  {
    method: 'get',
    path: '/',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.listTreatments(getCtx(req), parse(listQuery, req.query)));
    },
  },
  {
    method: 'get',
    path: '/:id',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.getTreatment(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'panchakarma:write' },
    idempotent: true,
    handler: async (req, res) => {
      res.status(201).json(await panchakarmaService.createTreatment(getCtx(req), parse(createSchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/:id/start',
    access: { permission: 'panchakarma:track' },
    handler: async (req, res) => {
      const body = parse(strictObject({ startDate: date.optional(), force: z.boolean().optional() }), req.body ?? {});
      res.json(await sessionService.startTreatment(getCtx(req), parse(idSchema, req.params.id), body));
    },
  },
  {
    method: 'put',
    path: '/:id/day/:dayId',
    access: { permission: 'panchakarma:track' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const dayId = parse(idSchema, req.params.dayId);
      res.json(await panchakarmaService.updateDay(getCtx(req), id, dayId, parse(updateDaySchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/:id/days',
    access: { permission: 'panchakarma:track' },
    handler: async (req, res) => {
      const body = parse(strictObject({ plan: z.string().max(2000).nullable().optional() }), req.body ?? {});
      res.status(201).json(await panchakarmaService.addDay(getCtx(req), parse(idSchema, req.params.id), body));
    },
  },
  {
    method: 'post',
    path: '/:id/days/insert',
    access: { permission: 'panchakarma:write' },
    idempotent: true,
    handler: async (req, res) => {
      const body = parse(insertDaySchema, req.body);
      res.status(201).json(await sessionService.insertDay(getCtx(req), parse(idSchema, req.params.id), body));
    },
  },
  {
    method: 'put',
    path: '/:id/day/:dayId/plan',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const dayId = parse(idSchema, req.params.dayId);
      res.json(await panchakarmaService.updateDayPlan(getCtx(req), id, dayId, parse(dayPlanSchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/:id/day/:dayId/remove',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const dayId = parse(idSchema, req.params.dayId);
      res.json(await sessionService.removeDay(getCtx(req), id, dayId, parse(forceSchema, req.body ?? {})));
    },
  },
  // ── Sessions (therapies of a day) ──
  {
    method: 'post',
    path: '/:id/sessions/:sessionId/repeat',
    access: { permission: 'panchakarma:track' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const sessionId = parse(idSchema, req.params.sessionId);
      res.json(await sessionService.repeatSchedule(getCtx(req), id, sessionId, parse(forceSchema, req.body ?? {})));
    },
  },
  {
    method: 'post',
    path: '/:id/day/:dayId/sessions',
    access: { permission: 'panchakarma:write' },
    idempotent: true,
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const dayId = parse(idSchema, req.params.dayId);
      res.status(201).json(await sessionService.addSession(getCtx(req), id, dayId, parse(addSessionSchema, req.body)));
    },
  },
  {
    method: 'put',
    path: '/:id/sessions/:sessionId',
    access: { permission: 'panchakarma:track' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const sessionId = parse(idSchema, req.params.sessionId);
      res.json(await sessionService.updateSession(getCtx(req), id, sessionId, parse(updateSessionSchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/:id/sessions/:sessionId/status',
    access: { permission: 'panchakarma:track' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const sessionId = parse(idSchema, req.params.sessionId);
      res.json(await sessionService.setSessionStatus(getCtx(req), id, sessionId, parse(sessionStatusSchema, req.body)));
    },
  },
  {
    method: 'delete',
    path: '/:id/sessions/:sessionId',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const sessionId = parse(idSchema, req.params.sessionId);
      res.json(await sessionService.removeSession(getCtx(req), id, sessionId));
    },
  },
  {
    method: 'post',
    path: '/:id/complete',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      const body = parse(reasonSchema, req.body ?? {});
      res.json(await panchakarmaService.setTreatmentStatus(getCtx(req), parse(idSchema, req.params.id), 'Completed', body.reason));
    },
  },
  {
    method: 'post',
    path: '/:id/cancel',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      const body = parse(reasonSchema, req.body ?? {});
      res.json(await panchakarmaService.setTreatmentStatus(getCtx(req), parse(idSchema, req.params.id), 'Cancelled', body.reason));
    },
  },
  {
    method: 'put',
    path: '/:id/price',
    access: { permission: 'billing:write' },
    handler: async (req, res) => {
      const body = parse(strictObject({ price: rupeesSchema.nullable() }), req.body);
      res.json(await panchakarmaService.setPrice(getCtx(req), parse(idSchema, req.params.id), body.price));
    },
  },
  {
    method: 'post',
    path: '/:id/invoice',
    access: { permission: 'billing:write' },
    idempotent: true,
    handler: async (req, res) => {
      const body = parse(strictObject({ discount: rupeesSchema.optional() }), req.body ?? {});
      res.status(201).json(await panchakarmaService.billTreatment(getCtx(req), parse(idSchema, req.params.id), body));
    },
  },
];

export const panchakarmaRoutes = buildRouter('/api/panchakarma', routes);
