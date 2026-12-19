"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getDashboardStats = getDashboardStats;
const context_1 = require("../auth/context");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
const inventory_service_1 = require("./inventory.service");
/**
 * "Today" is the clinic's calendar day in its own timezone (not the server's),
 * and every number is limited to the branches the user can see. Figures the
 * role is not allowed to see (e.g. revenue for a doctor) are null, not 0.
 */
async function getDashboardStats(ctx) {
    const { start, end, date } = (0, time_1.zonedDayRange)(ctx.timezone);
    const scope = (0, context_1.facilityScope)(ctx);
    const todayVisits = { AND: [scope, { date: { gte: start, lt: end } }] };
    // Clinic-wide takings are business data: only people who collect money (front desk,
    // pharmacy) or run the finances see them. Doctors can read a patient's bills, not the till.
    const canSeeRevenue = (0, context_1.hasPermission)(ctx, 'finance:read') || (0, context_1.hasPermission)(ctx, 'billing:write');
    const canSeeRequests = (0, context_1.hasPermission)(ctx, 'booking-request:read');
    const canSeeStock = (0, context_1.hasPermission)(ctx, 'inventory:read');
    const [appointmentsToday, myAppointmentsToday, totalPatients, totalPrescriptions, revenue, activeAppointments, newBookingRequests, lowStockItems] = await Promise.all([
        ctx.db.visit.count({ where: { AND: [todayVisits, { status: { not: 'Cancelled' } }] } }),
        ctx.isClinician
            ? ctx.db.visit.count({ where: { AND: [todayVisits, { doctorId: ctx.userId, status: { not: 'Cancelled' } }] } })
            : Promise.resolve(null),
        ctx.db.patient.count({ where: { deletedAt: null } }),
        ctx.db.prescription.count({ where: scope }),
        canSeeRevenue
            ? ctx.db.invoice.aggregate({
                where: { AND: [scope, { status: 'Paid', paidAt: { gte: start, lt: end } }] },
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
            ? ctx.db.inventory.count({ where: { AND: [scope, { stockCount: { lt: inventory_service_1.LOW_STOCK_THRESHOLD } }] } })
            : Promise.resolve(null),
    ]);
    return {
        date,
        timezone: ctx.timezone,
        appointmentsToday,
        myAppointmentsToday,
        totalPatients,
        totalPrescriptions,
        revenueToday: revenue ? (0, money_1.paiseToRupees)((0, money_1.toPaise)(revenue._sum.totalAmount ?? 0)) : null,
        activeAppointments,
        newBookingRequests,
        lowStockItems,
    };
}
