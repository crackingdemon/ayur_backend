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
