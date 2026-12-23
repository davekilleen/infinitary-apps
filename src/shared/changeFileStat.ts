import { z } from "zod";

/** Tests one changed test file gained, lost and newly skipped, counted by the host from its declarations (`changeTestCounts.ts`). */
export const changeTestCountsSchema = z.object({
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type ChangeTestCounts = z.infer<typeof changeTestCountsSchema>;

/**
 * Counts are null for binaries. Renames are reported as deletion and addition so both names reach the question.
 * `tests` is present only on a test file that declares a test in either version; a computer built before it sends none.
 */
export const changeFileStatSchema = z.object({
  path: z.string().min(1),
  status: z.enum(["A", "D", "M", "T"]),
  added: z.number().int().nonnegative().nullable(),
  deleted: z.number().int().nonnegative().nullable(),
  tests: changeTestCountsSchema.optional(),
});
export type ChangeFileStat = z.infer<typeof changeFileStatSchema>;
