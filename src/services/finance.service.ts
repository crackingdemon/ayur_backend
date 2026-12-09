import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit } from '../lib/audit';
import { ForbiddenError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';
import { paiseToDecimalString, paiseToRupees, toPaise } from '../lib/money';

export const TRANSACTION_TYPES = ['INCOME', 'EXPENSE'] as const;

export interface TransactionFilter {
  type?: (typeof TRANSACTION_TYPES)[number];
  from?: Date;
  to?: Date;
}

function buildWhere(ctx: RequestContext, f: TransactionFilter): Prisma.FinancialTransactionWhereInput {
  const and: Prisma.FinancialTransactionWhereInput[] = [facilityScope(ctx) as Prisma.FinancialTransactionWhereInput];
  if (f.type) and.push({ type: f.type });
  if (f.from || f.to) and.push({ date: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lt: f.to } : {}) } });
  return { AND: and };
}

export async function listTransactions(ctx: RequestContext, p: Pagination, f: TransactionFilter) {
  const where = buildWhere(ctx, f);
  const [data, total, sums] = await Promise.all([
    ctx.db.financialTransaction.findMany({ where, ...paginate(p), orderBy: { date: 'desc' } }),
    ctx.db.financialTransaction.count({ where }),
    ctx.db.financialTransaction.groupBy({ by: ['type'], where, _sum: { amount: true } }),
  ]);
  const sumOf = (t: string) => toPaise(sums.find((s) => s.type === t)?._sum.amount ?? 0);
  const income = sumOf('INCOME');
  const expense = sumOf('EXPENSE');
  return {
    data,
    meta: pageMeta(p, total),
    summary: { income: paiseToRupees(income), expense: paiseToRupees(expense), net: paiseToRupees(income - expense) },
  };
}

export async function addTransaction(
  ctx: RequestContext,
  input: {
    type: (typeof TRANSACTION_TYPES)[number];
    amount: number;
    category: string;
    description?: string;
    date?: Date;
    facilityId?: string | null;
  },
) {
  const facilityId = input.facilityId === undefined ? ctx.facilityId : input.facilityId;
  if (facilityId) {
    if (!canAccessFacility(ctx, facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
    const exists = await ctx.db.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
    if (!exists) throw new NotFoundError('Branch');
  }
  return ctx.db.$transaction(async (tx) => {
    const txn = await tx.financialTransaction.create({
      data: {
        organizationId: ctx.organizationId,
        facilityId,
        type: input.type,
        amount: paiseToDecimalString(toPaise(input.amount)),
        category: input.category,
        description: input.description ?? null,
        date: input.date ?? new Date(),
        createdById: ctx.userId,
      },
    });
    await audit(
      ctx,
      { action: 'finance.create', entityType: 'FinancialTransaction', entityId: txn.id, facilityId, changes: { after: input } },
      tx,
    );
    return txn;
  });
}
