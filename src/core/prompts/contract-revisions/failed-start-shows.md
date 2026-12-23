# Say Could not start ahead of any wait a failed start still has

INF-16076: two parts whose start failed sat four hours unstarted, because the first mate's `crew_status` read them as `queued` with the gate "Waiting for INF-15804", and it expected them to start once that task merged.
A failed start goes back on request, so its wait closing starts nothing; the part of the captain's approved plan named failed-start-shows makes the reads say so.

What the first mate is now served:
- `crew_status` gives an open task whose start failed, back on request with its saved notice, the status `could not start` in place of `queued`.
- The same task's `crew_status` gate and `tasks` waiting line lead with the failed start and its reason, then any wait it still has: "Could not start. <reason> Also: Waiting for INF-15804 · since <when it failed>". Before, a wait on another task, its parts, a plan's parts, a tag, an outside event or a gate stood in for the failed start.
- Refusals that name a task's state (`describeStatus`), such as a move's "only started work moves", say `could not start` for such a task in place of `queued`.

The core and every tool description are unchanged; these are tool answers and read fields, which cost nothing in the fixed context.
