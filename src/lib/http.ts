import { z } from 'zod';
import { BadRequestError } from './errors';

/** Lenient id check: gives a clean 400 for garbage instead of a DB error. */
export const idSchema = z
  .string()
  .trim()
  .min(1, 'Id is required')
  .max(64, 'Invalid id')
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid id');

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type Pagination = z.infer<typeof paginationSchema>;

export function paginate(p: Pagination) {
  return { skip: (p.page - 1) * p.limit, take: p.limit };
}

export function pageMeta(p: Pagination, total: number) {
  return { total, page: p.page, limit: p.limit, totalPages: Math.ceil(total / p.limit) };
}

/** Validate input with a Zod schema; throws a 400 with every issue listed. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    const first = issues[0];
    const message = first ? (first.path ? `${first.path}: ${first.message}` : first.message) : 'Invalid input';
    throw new BadRequestError(message, 'VALIDATION_FAILED', issues);
  }
  return result.data;
}

/** Optional trimmed string with a max length; empty string → undefined. */
export const optionalText = (max = 2000) =>
  z
    .string()
    .max(max)
    .transform((s) => s.trim())
    .optional()
    .transform((s) => (s === '' ? undefined : s));

/** For updates: '' or null clears the field (→ null); undefined leaves it unchanged. */
export const clearableText = (max = 2000) =>
  z
    .union([z.string().max(max), z.null()])
    .optional()
    .transform((s) => (s === undefined ? undefined : s === null || s.trim() === '' ? null : s.trim()));

export const requiredText = (max = 200) => z.string().trim().min(1, 'Required').max(max);

/** Strict object: unknown keys are rejected so frontend/backend drift fails loudly. */
export const strictObject = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

const emailRule = z.email('Enter a valid email address').max(254);

/** Optional email address: trimmed and lower-cased; empty → undefined. */
export const optionalEmail = () =>
  z
    .string()
    .max(254)
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.union([z.literal(''), emailRule]))
    .optional()
    .transform((s) => (s ? s : undefined));

/** For updates: '' or null clears the address (→ null); undefined leaves it unchanged. */
export const clearableEmail = () =>
  z
    .union([z.string().max(254), z.null()])
    .optional()
    .transform((s) => (s === undefined ? undefined : s === null ? null : s.trim().toLowerCase()))
    .pipe(z.union([z.undefined(), z.null(), z.literal(''), emailRule]))
    .transform((s) => (s === '' ? null : s));

/** A video meeting link (e.g. https://meet.google.com/abc-defg-hij): https only. '' or null clears it. */
export const meetingLinkSchema = () =>
  z
    .union([z.string().max(300), z.null()])
    .transform((s) => (s === null ? null : s.trim()))
    .refine((s) => s === null || s === '' || isHttpsUrl(s), 'Enter the full meeting link, starting with https://')
    .transform((s) => (s ? s : null));

function isHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && Boolean(u.hostname) && !/\s/.test(value);
  } catch {
    return false;
  }
}
