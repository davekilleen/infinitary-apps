# A timeline reading carries the facts of an offer's choices

A task detail's timeline reading (`inf:tasks:detail`, `timelineReadingSchema`) may carry `choicesSaid`, one fact or null for each choice line closing an offer's `text` (docs/i18n.md, "Saved facts"), such as the recommended mark or the app's Decline, so a window words those lines in its own language.
Its `text` still holds the English, which agents read, so a view from before shows that, as it did.
An older home sends no `choicesSaid`, and a newer view shows the choices' English.
A task-event reading may also carry `summarySaid` now, the fact of the Activity line the app wrote for that event, which `timeline-reading-summary-said` already describes.
