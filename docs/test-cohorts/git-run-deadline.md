# The Git run deadline test

`src/core/workspace/gitProcess.integration.test.ts` starts real Git at the run's own priority and holds the main thread busy for half a second while Git exits.
Its budget is the 5 s default (0.53 s on Linux, including the half-second hold).
