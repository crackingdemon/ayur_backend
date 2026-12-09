"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TRANSACTION_TYPES = void 0;
exports.listTransactions = listTransactions;
exports.addTransaction = addTransaction;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
exports.TRANSACTION_TYPES = ['INCOME', 'EXPENSE'];
function buildWhere(ctx, f) {
    const and = [(0, context_1.facilityScope)(ctx)];
    if (f.type)
        and.push({ type: f.type });
    if (f.from || f.to)
        and.push({ date: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lt: f.to } : {}) } });
    return { AND: and };
}
async function listTransactions(ctx, p, f) {
    const where = buildWhere(ctx, f);
    const [data, total, sums] = await Promise.all([
        ctx.db.financialTransaction.findMany({ where, ...(0, http_1.paginate)(p), orderBy: { date: 'desc' } }),
        ctx.db.financialTransaction.count({ where }),
        ctx.db.financialTransaction.groupBy({ by: ['type'], where, _sum: { amount: true } }),
    ]);
    const sumOf = (t) => (0, money_1.toPaise)(sums.find((s) => s.type === t)?._sum.amount ?? 0);
    const income = sumOf('INCOME');
    const expense = sumOf('EXPENSE');
    return {
        data,
        meta: (0, http_1.pageMeta)(p, total),
        summary: { income: (0, money_1.paiseToRupees)(income), expense: (0, money_1.paiseToRupees)(expense), net: (0, money_1.paiseToRupees)(income - expense) },
    };
}
async function addTransaction(ctx, input) {
    const facilityId = input.facilityId === undefined ? ctx.facilityId : input.facilityId;
    if (facilityId) {
        if (!(0, context_1.canAccessFacility)(ctx, facilityId))
            throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
        const exists = await ctx.db.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
        if (!exists)
            throw new errors_1.NotFoundError('Branch');
    }
    return ctx.db.$transaction(async (tx) => {
        const txn = await tx.financialTransaction.create({
            data: {
                organizationId: ctx.organizationId,
                facilityId,
                type: input.type,
                amount: (0, money_1.paiseToDecimalString)((0, money_1.toPaise)(input.amount)),
                category: input.category,
                description: input.description ?? null,
                date: input.date ?? new Date(),
                createdById: ctx.userId,
            },
        });
        await (0, audit_1.audit)(ctx, { action: 'finance.create', entityType: 'FinancialTransaction', entityId: txn.id, facilityId, changes: { after: input } }, tx);
        return txn;
    });
}
