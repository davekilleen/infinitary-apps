# How long a project's first clone may take

A computer that runs work clones a project once, before its first task there (`WorkingCopies.cloneOnce`, `src/core/helper/workingCopies.ts`).
The clone's download has no limit on its whole length, since a large project on a slow link takes far longer than a later fetch.
It is stopped only after five minutes with no progress from git (`CLONE_STALL_MS`).
Its reads before the download, and the fetch each later task starts with, are bound by two minutes (`FETCH_TIMEOUT_MS`).
A clone a limit stops, there or at the home, says it timed out and leaves nothing behind.
