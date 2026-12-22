# A changed crew row and allowance carry only what changed

A follow-up of issue #1208, a report that wakes resend context the first mate already holds.
A crew row went again whole when any of its facts changed, its long allowed-consent words included, and the whole allowance line went again when any account's words did.
Spend priority was shown to two decimals, and it is measured against the clock, and a held reading gave its age, so the line changed with no new reading.

What the first mate is now told:

- `delivery` on a complete context adds how an `updated` row reads: it carries only the facts that changed in a row the first mate already holds, each replacing that fact; `gone` names facts the row no longer has; its other facts stand; an `updated` row it does not hold is ignored. The words cost about 60 tokens, once per complete context.
- `crew` sends such rows, each with its `task_id` and `key`. A row new to the first mate is still whole, under `changed`.
- `quota` is one row an account, `id`, `account` and `allowance`, and a later context carries only the accounts whose allowance changed.
- Spend priority shows one decimal, so it goes again only when a tenth moves, and a held reading says when it was measured, not how long ago. This replaces the age that `held-claude-reading-age.md` added.

Home: the context block (`DELIVERY_COMPLETE`, `allowanceRows`).
The served prompt and tools are unchanged.
