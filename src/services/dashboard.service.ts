import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { facilityScope, hasPermission } from '../auth/context';
import { paiseToRupees, toPaise } from '../lib/money';
import { zonedDayRange } from '../lib/time';
import { LOW_STOCK_THRESHOLD } from './inventory.service';

/**
 * "Today" is the clinic's calendar day in its own timezone (not the server's),
 * and every number is limited to the branches the user can see. Figures the
 * role is not allowed to see (e.g. revenue for a doctor) are null, not 0.
 */
export async function getDashboardStats(ctx: RequestContext) {
  const { start, end, date } = zonedDayRange(ctx.timezone);
  const scope = facilityScope(ctx);
  const todayVisits: Prisma.VisitWhereInput = { AND: [scope as Prisma.VisitWhereInput, { date: { gte: start, lt: end } }] };

  // Clinic-wide takings are business data: only people who collect money (front desk,
  // pharmacy) or run the finances see them. Doctors can read a patient's bills, not the till.
  const canSeeRevenue = hasPermission(ctx, 'finance:read') || hasPermission(ctx, 'billing:write');
  const canSeeRequests = hasPermission(ctx, 'booking-request:read');
  const canSeeStock = hasPermission(ctx, 'inventory:read');

  const [appointmentsToday, myAppointmentsToday, totalPatients, totalPrescriptions, revenue, activeAppointments, newBookingRequests, lowStockItems] =
    await Promise.all([
      ctx.db.visit.count({ where: { AND: [todayVisits, { status: { not: 'Cancelled' } }] } }),
      ctx.isClinician
        ? ctx.db.visit.count({ where: { AND: [todayVisits, { doctorId: ctx.userId, status: { not: 'Cancelled' } }] } })
        : Promise.resolve(null),
      ctx.db.patient.count({ where: { deletedAt: null } }),
      ctx.db.prescription.count({ where: scope as Prisma.PrescriptionWhereInput }),
      canSeeRevenue
        ? ctx.db.invoice.aggregate({
            where: { AND: [scope as Prisma.InvoiceWhereInput, { status: 'Paid', paidAt: { gte: start, lt: end } }] },
            _sum: { totalAmount: true },
          })
        : Promise.resolve(null),
      ctx.db.visit.findMany({
        where: { AND: [todayVisits, { status: { in: ['Waiting', 'In Consultation'] } }] },
        include: { patient: { select: { id: true, patientCode: true, name: true, age: true, gender: true, phone: true } } },
        orderBy: { date: 'asc' },
        take: 10,
      }),
      canSeeRequests ? ctx.db.bookingRequest.count({ where: { status: 'New' } }) : Promise.resolve(null),
      canSeeStock
        ? ctx.db.inventory.count({ where: { AND: [scope as Prisma.InventoryWhereInput, { stockCount: { lt: LOW_STOCK_THRESHOLD } }] } })
        : Promise.resolve(null),
    ]);

  return {
    date,
    timezone: ctx.timezone,
    appointmentsToday,
    myAppointmentsToday,
    totalPatients,
    totalPrescriptions,
    revenueToday: revenue ? paiseToRupees(toPaise(revenue._sum.totalAmount ?? 0)) : null,
    activeAppointments,
    newBookingRequests,
    lowStockItems,
  };
}
