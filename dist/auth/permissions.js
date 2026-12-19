"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ROLE_PERMISSIONS = exports.PERMISSIONS = void 0;
exports.permissionsFor = permissionsFor;
/**
 * Permission matrix. Routes declare ONE permission each (see routes/*.ts);
 * a test fails if any route is registered without one. Default = deny.
 */
exports.PERMISSIONS = [
    'dashboard:read',
    'org:manage',
    'patient:read',
    'patient:write',
    'appointment:read',
    'appointment:write',
    'appointment:status',
    'appointment:reassign',
    'emr:read',
    'emr:write',
    'prescription:read',
    'prescription:write',
    'prescription:dispense',
    'inventory:read',
    'inventory:write',
    'billing:read',
    'billing:write',
    'finance:read',
    'finance:write',
    'panchakarma:read',
    'panchakarma:write',
    'panchakarma:track',
    'panchakarma:packages',
    'staff:read',
    'staff:manage',
    'schedule:manage',
    'facility:read',
    'facility:manage',
    'booking-request:read',
    'booking-request:write',
    'audit:read',
];
const ALL = new Set(exports.PERMISSIONS);
exports.ROLE_PERMISSIONS = {
    ADMIN: ALL,
    DOCTOR: new Set([
        'dashboard:read',
        'patient:read',
        'patient:write',
        'appointment:read',
        'appointment:write',
        'appointment:status',
        'appointment:reassign', // service limits doctors to taking a visit over themselves
        'emr:read',
        'emr:write',
        'prescription:read',
        'prescription:write',
        'inventory:read',
        'billing:read',
        'panchakarma:read',
        'panchakarma:write',
        'panchakarma:track',
        'staff:read',
        'facility:read',
        'booking-request:read',
    ]),
    RECEPTIONIST: new Set([
        'dashboard:read',
        'patient:read',
        'patient:write',
        'appointment:read',
        'appointment:write',
        'appointment:status',
        'appointment:reassign',
        'prescription:read',
        'inventory:read',
        'billing:read',
        'billing:write',
        'panchakarma:read',
        'panchakarma:track', // front desk marks sessions done; prescribing stays with doctors
        'staff:read',
        'facility:read',
        'booking-request:read',
        'booking-request:write',
    ]),
    PHARMACIST: new Set([
        'dashboard:read',
        'patient:read',
        'prescription:read',
        'prescription:dispense',
        'inventory:read',
        'inventory:write',
        'billing:read',
        'billing:write',
        'facility:read',
    ]),
};
function permissionsFor(role) {
    return exports.ROLE_PERMISSIONS[role] ?? new Set();
}
