# A whole-crew status read answers one line a task

From issue #1208, a report that reads and writes answer far more than the agent needs and fill its context.
`crew_status` without a task answered the full record of every live task as indented JSON, most of it text the first mate was not asking about.

What the first mate is now served:

- `crew_status` for the whole crew answers one line a task: its key, id, status, title and `has`, which names the notable facts its full record holds, with the last checks reading beside `ci`.
- `crew_status` for one task answers its full record as before, and takes the task's key as well as its id.
- Both reads mark a title an unsafe data reader wrote, as the context's crew row does; the list ends with one reminder for them all.
- A reader's own last report keeps the marks it was saved with, and one cut to length gets back its closing mark and its reminder after the cut.

Homes: what each read answers is the `crew_status` description; the key is its `task_id` parameter.
The core is unchanged.

Served sentences altered:

1. tool crew_status
   - Before: Fresh structured state of the crew - one task or all.
   - After: Fresh structured state of the crew: one task's full record, or one line a task for all, whose has names what else stands in that task's record.
   - Mark: kept, saying what each read answers.
2. tool crew_status · task_id
   - Before: One task id; omit for the whole crew
   - After: One task id or key; omit for the whole crew
   - Mark: kept, with the key added.

The first mate's fixed context grows by about 25 tokens.
