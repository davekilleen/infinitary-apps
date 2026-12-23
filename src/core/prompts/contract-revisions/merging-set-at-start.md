# Merging set at start from a heard direction

INF-15301 found that work a standing direction lets merge on its own, such as a held batch's fix, waited for the captain's merge click: while the decision model's merge use is on, the first mate could not set a task's merging from a direction, and the merge question at the offer answered unsure on every such card.
The captain approved its plan with the choice "Set at start; only a named exception or risk rule holds it", and this is that plan's start-merge-setting part.

What changed for the first mate:

- `update_task`'s `direction` description now says that, while the merge use is on, `autonomy: on` from a direction is taken only before the task starts, from a direction heard from the captain that lets a kind of work merge on its own, when the task is that kind from the start; a kind only the finished change shows, such as tests only, stays with the merge offer; and the merge card still asks when that direction's risk rule or the merge offer finds an exception it names.
- A new top-level parameter, `direction_item`, names the item of a numbered direction that names the task's kind; the task's policy keeps the direction, its revision and the item, and the merge lines name them.
- `spawn_crewmate`'s `direction` description says `autonomy_ask` true takes a direction only as `update_task`'s says, with its own `direction_item`; otherwise `autonomy_ask` stays for the captain's own words for the task.
- The two refusals that turned such an edit away now say what passes: a task that has not started and a heard direction naming its kind with autonomy on. Setting it on a started task is refused in words saying only the captain's own words for that task set it then.
- The captain-start, queued and ready-start wakes, which tell the first mate to apply standing directions with `update_task`, now say merging is set when the merge use is off, or while it is on only from a heard direction naming the task's kind, with `direction_item`, in place of "merging only when the merge decision use is off".
- The batch-held wake, where the first mate starts every held batch's repair, now says that while the merge use is on and a direction heard from the captain lets a held batch's fix merge on its own, the repair is started with `autonomy_ask` true, citing that direction and its item.

What changed for the crew: a task set this way is told, in its brief and on restart, which direction and item set it, to declare `asks_first` citing it when its finished change falls under an exception the direction names, and that the app also holds the card when that direction's risk rule or the merge offer says to ask.

Homes: the three start wakes (`src/core/orchestrator/startWakes.ts`, pointing at the rule), the batch-held wake (`src/core/orchestrator/noticeWakes.ts`, for the held batch's repair), `update_task`'s `direction` and `direction_item` descriptions (the rule), `spawn_crewmate`'s `direction` and `direction_item` descriptions (pointing at it), the two refusals in `src/core/orchestrator/firstmateTaskTools.ts` and `firstmateTools.ts`, and the builder's brief for the crew's line.
The descriptions and wakes grow by about 195 tokens, and the batch-held wake by about 45 when it is served, of fixed context (characters / 4).

Served sentences removed or altered (`node scripts/served-sentences.ts`):

1. tool spawn_crewmate · direction
   - Before: While the merge decision use is on, omit both: the app reads directions at the merge offer.
   - After: While the merge decision use is on, autonomy_ask true takes one only as update_task's direction says, with direction_item; else autonomy_ask is only for the captain's own words for this task.
   - Mark: dropped ("omit both: the app reads directions at the merge offer"), since a direction naming the task's kind may now set merging at the start; the merge offer still reads every direction.
2. tool update_task · direction
   - Before: When the merge decision use is on, do not set autonomy from directions; the app applies them at the merge offer.
   - After: While the merge decision use is on, autonomy on from a direction is taken only before the task starts, and only from a direction heard from the captain that lets a kind of work merge on its own, when this task is that kind from the start, such as a fix for a broken main or a held batch, or a file split.
   - Mark: dropped ("do not set autonomy from directions"), since the captain's plan choice lets a heard direction set it before the task starts; "the app applies them at the merge offer" moved to "Leave a kind only the finished change can show, such as tests only, to the merge offer."
3. wake captain start, queued start and ready start
   - Before: Apply every standing direction that bears on it with update_task (delivery, care, model, runs_on; merging only when the merge decision use is off), passing direction with each direction's id
   - After: Apply every standing direction that bears on it with update_task (delivery, care, model, runs_on; merging when the merge decision use is off, or while it is on only from a heard direction naming this task's kind, with direction_item), passing direction with each direction's id
   - Mark: kept, with "only" moved to the merge-use-on case and the heard direction naming the task's kind added, since such a direction may now set merging before the task starts.
4. wake batch held
   - Before: (no sentence)
   - After: While the merge decision use is on and a standing direction heard from the captain lets a held batch's fix merge on its own, spawn it with autonomy_ask true, passing direction with that direction's id and direction_item with its item.
   - Mark: added, since every held batch's repair starts from this wake and a direction letting its fix merge on its own may now set merging at the start.
