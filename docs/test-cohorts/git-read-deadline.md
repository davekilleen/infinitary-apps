# The budget of the check on a Git read at its deadline

This row belongs to the table of budgets in `docs/test-cohorts.md`.

| File | Depends on | Budget |
| --- | --- | --- |
| `src/core/workspace/gitProcess.integration.test.ts` | real Git with its answer held past the deadline, and a program-thread result whose stop cuts the output before a clean exit | 5 s default |
