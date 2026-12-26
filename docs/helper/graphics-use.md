# The graphics chip's use

On a Mac with an Apple chip a resource reading carries `graphics.busyFraction`,
the share of the graphics chip in use by its driver's own figure (`readGraphicsBusy`, `src/core/placed/macGraphics.ts`).
It is read as the processor window ends, without starting a program.
Each task's share, and `other`, also carries `graphicsFraction`,
the share of the chip its programs used between the two process readings, at most the whole of it.
A task's Use line names it, and a memory warning leaves it out.

Both are absent on every other computer, on an older one and where the chip does not answer, and a task's share also while one of its programs cannot be measured.
Absent is unknown, never 0, and costs the rest of the reading nothing.
Apple documents none of the driver's values, so each is read only when it has the type expected of it.
One of another type, or a connection that does not tell its program or its time, is a chip that does not answer.
A connection that has drawn nothing yet has an empty list, which is 0.

What a run that fills the chip leads to is in `docs/heavy-runs.md`, "A run that fills the graphics chip".
