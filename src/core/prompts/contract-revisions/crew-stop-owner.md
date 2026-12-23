# A crew stop names its wait's owner, and the wakes list only the moves the tools take

Every crewmate stop so far reached the captain as a standing-still card, though each said in its until that another task or the first mate would end the wait: the until was words, with no owner the host could read.
The wakes about such work also offered `update_task` drop, which the tool refuses for started work, and named no link, so the first mate's one way without the captain failed and the card followed.
INF-15889's approved plan, part wait-owner, gives the stop a typed owner and has each wake list only moves the tools take for the task's state; the captain asked that the first mate resolve such gaps itself rather than let a meaningless decision reach them.

What a crewmate now reads:

- The report tool's `stop` takes `owner`: `task`, `firstmate`, `outside` or `captain`, with `task` named in `waits_on`. Its home is the `stop.owner` field description. A task wait keeps one way to be named, `waits_on` (direction d:d-ujycf8), and its links are the record.
- The report is refused for `owner` task without `waits_on`. The words are the refusal's alone.

What the first mate is now told:

- The `next-move` wake's crew-stop form leads with the stop's owner, then names the link with `link_tasks` blocks, the close with `settle_task` done why carried_on or discard, and the captain's card only when the captain owns the wait. It no longer names `update_task` drop, which started work refuses.
- The `next-move` wake on other begun work names the same moves for started work in the backlog, and for open work `update_task` `start_policy` when-ready with `blocked_by` in the same call, a drop with `replaced_by`, and the captain's card only when the captain owns the wait. The open-work start says the same: when-ready goes with `blocked_by`. Started work whose wait was on work that closed without finishing names that work, and since its start stays refused while that dead edge stands, the wake names a `link_tasks` replaced-by link from the closed task to its carrier, which moves the wait, or the dead edge's removal.
- The `backlog-news` wake adds the link to the work whose close the task waits on.
- The `idle-stall` wake's ways add "Link it to the task whose close it waits on", a `link_tasks` blocks way that needs no consent.
- The `nothing-merged` wake names its moves: a link to the task now carrying the work, a start when the goal says the outside item hears anyway (for a tag-moment task, that its start is refused, since work with nothing merged never reaches a tag), a drop with `replaced_by`, and the captain's card only when neither the goal nor the standing directions say.

- The refused start of a crew stop (`update_task` start_now with neither the captain's words nor a reason) names the captain's card only when the captain owns the wait or no owner is saved; when the first mate owns it, it says to do what the stop waits until, then start with reason naming what was done; otherwise it says to leave the task waiting, or link it when another task's close ends the wait.

Each of these words is its wake's or its refusal's alone. The standing-still card's line in the `next-move` wake stays: the card still follows a turn that leaves the task standing until the plan's part owner-first changes that.

The host keeps only typed facts: the stop's owner, the blocks links and whether each waited task closed done. Which move fits stays the first mate's judgment.
The first mate's fixed context does not grow; the crewmate's grows by the one `stop.owner` field description.

Served sentences removed or altered (`node scripts/served-sentences.ts`), against the base this change builds on: none in the first mate's or a crewmate's fixed instructions.
It adds two crewmate sentences, the same `stop.owner` description on the report tool and on `infinitary-task-axi report`.
The wake words above are served only when their wake fires, so that listing does not read them; their old and new forms sit in the wake word tests.
