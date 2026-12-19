"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.meetingLinkSchema = exports.clearableEmail = exports.optionalEmail = exports.strictObject = exports.requiredText = exports.clearableText = exports.optionalText = exports.paginationSchema = exports.idSchema = void 0;
exports.paginate = paginate;
exports.pageMeta = pageMeta;
exports.parse = parse;
const zod_1 = require("zod");
const errors_1 = require("./errors");
/** Lenient id check: gives a clean 400 for garbage instead of a DB error. */
exports.idSchema = zod_1.z
    .string()
    .trim()
    .min(1, 'Id is required')
    .max(64, 'Invalid id')
    .regex(/^[A-Za-z0-9_-]+$/, 'Invalid id');
exports.paginationSchema = zod_1.z.object({
    page: zod_1.z.coerce.number().int().min(1).max(100_000).default(1),
    limit: zod_1.z.coerce.number().int().min(1).max(100).default(20),
});
function paginate(p) {
    return { skip: (p.page - 1) * p.limit, take: p.limit };
}
function pageMeta(p, total) {
    return { total, page: p.page, limit: p.limit, totalPages: Math.ceil(total / p.limit) };
}
/** Validate input with a Zod schema; throws a 400 with every issue listed. */
function parse(schema, value) {
    const result = schema.safeParse(value);
    if (!result.success) {
        const issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
        const first = issues[0];
        const message = first ? (first.path ? `${first.path}: ${first.message}` : first.message) : 'Invalid input';
        throw new errors_1.BadRequestError(message, 'VALIDATION_FAILED', issues);
    }
    return result.data;
}
/** Optional trimmed string with a max length; empty string → undefined. */
const optionalText = (max = 2000) => zod_1.z
    .string()
    .max(max)
    .transform((s) => s.trim())
    .optional()
    .transform((s) => (s === '' ? undefined : s));
exports.optionalText = optionalText;
/** For updates: '' or null clears the field (→ null); undefined leaves it unchanged. */
const clearableText = (max = 2000) => zod_1.z
    .union([zod_1.z.string().max(max), zod_1.z.null()])
    .optional()
    .transform((s) => (s === undefined ? undefined : s === null || s.trim() === '' ? null : s.trim()));
exports.clearableText = clearableText;
const requiredText = (max = 200) => zod_1.z.string().trim().min(1, 'Required').max(max);
exports.requiredText = requiredText;
/** Strict object: unknown keys are rejected so frontend/backend drift fails loudly. */
const strictObject = (shape) => zod_1.z.strictObject(shape);
exports.strictObject = strictObject;
const emailRule = zod_1.z.email('Enter a valid email address').max(254);
/** Optional email address: trimmed and lower-cased; empty → undefined. */
const optionalEmail = () => zod_1.z
    .string()
    .max(254)
    .transform((s) => s.trim().toLowerCase())
    .pipe(zod_1.z.union([zod_1.z.literal(''), emailRule]))
    .optional()
    .transform((s) => (s ? s : undefined));
exports.optionalEmail = optionalEmail;
/** For updates: '' or null clears the address (→ null); undefined leaves it unchanged. */
const clearableEmail = () => zod_1.z
    .union([zod_1.z.string().max(254), zod_1.z.null()])
    .optional()
    .transform((s) => (s === undefined ? undefined : s === null ? null : s.trim().toLowerCase()))
    .pipe(zod_1.z.union([zod_1.z.undefined(), zod_1.z.null(), zod_1.z.literal(''), emailRule]))
    .transform((s) => (s === '' ? null : s));
exports.clearableEmail = clearableEmail;
/** A video meeting link (e.g. https://meet.google.com/abc-defg-hij): https only. '' or null clears it. */
const meetingLinkSchema = () => zod_1.z
    .union([zod_1.z.string().max(300), zod_1.z.null()])
    .transform((s) => (s === null ? null : s.trim()))
    .refine((s) => s === null || s === '' || isHttpsUrl(s), 'Enter the full meeting link, starting with https://')
    .transform((s) => (s ? s : null));
exports.meetingLinkSchema = meetingLinkSchema;
function isHttpsUrl(value) {
    try {
        const u = new URL(value);
        return u.protocol === 'https:' && Boolean(u.hostname) && !/\s/.test(value);
    }
    catch {
        return false;
    }
}
