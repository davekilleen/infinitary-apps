# Put a card aside and bring it forward

For INF-15566, part 2 of INF-15559's approved plan "one place for every card, read and moved the same everywhere", the captain asked for clear actions to move a card between put aside and in front of them.
On whether the first mate may put a card aside, the captain answered: "Yes, only when you ask, never on its own".

What the first mate is now told, all in the app action catalog's lines, which `app_state` serves and the fixed context does not carry:

- A new asked-tier line, `card-aside`, puts a card aside only when the captain asks, never on the first mate's own judgment. A row of an automation card puts that card aside, and a card waiting for a merge or a close-out stays waiting and arrives aside, while one waiting for its author's answer comes back when they answer. Its home is the catalog line.
- `show-card`'s line now says where a card goes: to the front of the stack, from aside too, with a row bringing its automation card; a card waiting for a merge or its author's answer stays off the stack until then. Its `current` lists each open card off the stack by its place, and the line says to bring back every card whose place is aside when the captain asks for all of them. The line no longer says never to minimize a card, since `card-aside` now owns that rule.

Each first mate move leaves one Activity line; the captain's own minus leaves none, as before.
No served sentence of the prompt or a tool description changes (`node scripts/served-sentences.ts --base 072cc3fc25`: 0 removed or altered for the first mate and the crewmate).
