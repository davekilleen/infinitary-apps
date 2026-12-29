# How long a project's first clone may take

A computer that runs work clones a project once, before its first task there (`WorkingCopies.cloneOnce`, `src/core/helper/workingCopies.ts`).
There is no total time limit for the first download, since a large project on a slow link takes far longer than a later fetch.
The app stops the fetch after five minutes without output from Git (`CLONE_STALL_MS`); progress updates and other output both reset the timer on the thread running Git.
Its reads before the download, and the fetch each later task starts with, are bound by two minutes (`FETCH_TIMEOUT_MS`).
When a time limit stops a clone, there or at the home, the app says it timed out and tries to remove the unfinished copy.
