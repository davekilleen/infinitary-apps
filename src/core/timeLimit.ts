/**
 * Work a computer that runs work stopped because its own time limit passed
 * (`time-limit-failures`). Its name is the one `AbortSignal.timeout` gives its
 * reason, so `passedTimeLimit` reads a limit that passed there as one here.
 */
export class TimeLimitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TimeoutError";
  }
}

/**
 * Whether work failed because a time limit stopped it, read from the types a
 * limit leaves and never from the words: a signal's `TimeoutError`, which an
 * abort carries as its cause, or `killed`, which a program's own limit sets
 * (`runGitProcess`, `execFile`). Carried as is, or as the cause of an error a
 * step wrapped it in. An abort someone asked for is not a limit.
 */
export function passedTimeLimit(caught: unknown): boolean {
  const seen = new Set<unknown>();
  let at: unknown = caught;
  while (at instanceof Error && !seen.has(at)) {
    if (at.name === "TimeoutError" || (at as { killed?: unknown }).killed === true) return true;
    seen.add(at);
    at = at.cause;
  }
  return false;
}
