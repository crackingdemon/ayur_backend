"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.tenantDb = tenantDb;
const prisma_1 = require("./prisma");
const errors_1 = require("./errors");
/**
 * Tenant-scoped Prisma client.
 *
 * Every query made through it is automatically limited to ONE clinic:
 *   - reads/updates/deletes get `organizationId = <clinic>` added to `where`
 *   - creates get `organizationId = <clinic>` set on the data
 *   - any attempt to use a different organizationId throws TenantViolationError
 *   - models that are not clinic-owned (User, Organization) are refused, so
 *     global tables can only be reached through dedicated, reviewed code paths
 *
 * Together with the composite foreign keys in the schema this gives two
 * independent layers: application code cannot *read* another clinic's rows by
 * id, and the database refuses to *link* to another clinic's rows.
 *
 * Raw SQL ($queryRaw/$executeRaw) is NOT intercepted; the few raw queries in
 * the codebase pass organizationId explicitly.
 */
const TENANT_MODELS = new Set([
    'Facility',
    'UserFacilityAccess',
    'OrganizationMember',
    'Session',
    'Patient',
    'Visit',
    'ModernEMR',
    'AyurvedicEMR',
    'Diagnosis',
    'Inventory',
    'Prescription',
    'PrescriptionItem',
    'InvoiceItem',
    'Invoice',
    'InvoiceSequence',
    'FinancialTransaction',
    'InventoryTransaction',
    'PanchakarmaTreatment',
    'PanchakarmaDay',
    'TreatmentPackage',
    'TreatmentPackageDay',
    'TreatmentPackageSession',
    'PanchakarmaSession',
    'Therapy',
    'Therapist',
    'TherapyRoom',
    'PrescriptionTemplate',
    'DoctorSchedule',
    'DoctorLeave',
    'AuditLog',
    'IdempotencyKey',
    'BookingRequest',
    'OnlineBookingHours',
    'OnlineBookingClosure',
    'EmailOutbox',
]);
const WHERE_OPERATIONS = new Set([
    'findUnique',
    'findUniqueOrThrow',
    'findFirst',
    'findFirstOrThrow',
    'findMany',
    'count',
    'aggregate',
    'groupBy',
    'update',
    'updateMany',
    'updateManyAndReturn',
    'delete',
    'deleteMany',
    'upsert',
]);
function scopeWhere(where, organizationId, model) {
    const w = (where ?? {});
    if (w.organizationId !== undefined && w.organizationId !== organizationId) {
        throw new errors_1.TenantViolationError(`${model}: query for another clinic's organizationId`);
    }
    return { ...w, organizationId };
}
function scopeCreate(data, organizationId, model) {
    const d = (data ?? {});
    if ('organization' in d) {
        throw new errors_1.TenantViolationError(`${model}: use the scalar organizationId, not the organization relation`);
    }
    if (d.organizationId !== undefined && d.organizationId !== organizationId) {
        throw new errors_1.TenantViolationError(`${model}: create for another clinic's organizationId`);
    }
    return { ...d, organizationId };
}
function guardUpdate(data, organizationId, model) {
    const d = (data ?? {});
    const rel = d.organization;
    // A nested `organization: { update }` edits the caller's own clinic and is
    // allowed; anything that re-links the row to a clinic is not.
    const relinks = rel !== undefined && ['connect', 'connectOrCreate', 'create', 'disconnect', 'set'].some((k) => k in rel);
    if (relinks || (d.organizationId !== undefined && d.organizationId !== organizationId)) {
        throw new errors_1.TenantViolationError(`${model}: rows cannot be moved to another clinic`);
    }
}
function tenantDb(organizationId) {
    if (!organizationId)
        throw new errors_1.TenantViolationError('tenantDb requires an organizationId');
    return prisma_1.prisma.$extends({
        name: 'tenant-scope',
        query: {
            $allModels: {
                async $allOperations({ model, operation, args, query }) {
                    if (!TENANT_MODELS.has(model)) {
                        throw new errors_1.TenantViolationError(`${model} is not a clinic-scoped model; access it through a dedicated service with the base client`);
                    }
                    const a = (args ?? {});
                    if (WHERE_OPERATIONS.has(operation)) {
                        a.where = scopeWhere(a.where, organizationId, model);
                    }
                    switch (operation) {
                        case 'create':
                            a.data = scopeCreate(a.data, organizationId, model);
                            break;
                        case 'createMany':
                        case 'createManyAndReturn': {
                            const rows = Array.isArray(a.data) ? a.data : [a.data];
                            a.data = rows.map((row) => scopeCreate(row, organizationId, model));
                            break;
                        }
                        case 'upsert':
                            a.create = scopeCreate(a.create, organizationId, model);
                            guardUpdate(a.update, organizationId, model);
                            break;
                        case 'update':
                        case 'updateMany':
                        case 'updateManyAndReturn':
                            guardUpdate(a.data, organizationId, model);
                            break;
                        default:
                            break;
                    }
                    return query(a);
                },
            },
        },
    });
}
