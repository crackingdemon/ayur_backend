"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.rupeesSchema = void 0;
exports.toPaise = toPaise;
exports.paiseToDecimalString = paiseToDecimalString;
exports.paiseToRupees = paiseToRupees;
const zod_1 = require("zod");
function toPaise(value) {
    if (value === null || value === undefined)
        return 0;
    const n = Number(typeof value === 'number' ? value : value.toString());
    if (!Number.isFinite(n))
        throw new Error(`Invalid money value: ${String(value)}`);
    return Math.round(n * 100);
}
/** Paise → decimal string accepted by Prisma for DECIMAL columns. */
function paiseToDecimalString(paise) {
    if (!Number.isInteger(paise))
        throw new Error('paise must be an integer');
    const sign = paise < 0 ? '-' : '';
    const abs = Math.abs(paise);
    return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
function paiseToRupees(paise) {
    return paise / 100;
}
const MAX_RUPEES = 10_000_000; // ₹1 crore per line/invoice is far above any clinic bill
/** Zod schema for a rupee amount from the client: ≥ 0, ≤ 2 decimals, bounded. */
exports.rupeesSchema = zod_1.z
    .number()
    .finite()
    .min(0, 'Amount cannot be negative')
    .max(MAX_RUPEES, 'Amount is too large')
    .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Amount can have at most 2 decimal places');
