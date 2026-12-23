# A secret set to Always allowed is the yes for its own use

The captain asked for a setting that lets a kept secret be used with no approval card, for keys a provider's usage caps already protect.
A kept secret is now at Asks you or Always allowed (`docs/secrets.md`, "Always allowed"), and the Secrets card's Always allow sets every key it names to Always allowed.
The crew's validation rule (`RIGOR_SAFETY`) now says what that setting covers: when Secrets' check answers that every key is Always allowed, the captain's setting is the yes for those keys' own use and spending, so the crewmate raises no card for that, while a send, deploy, publication, real data or anything others can see keeps its own consent.
Its homes: the rule in `RIGOR_SAFETY`; Secrets' check and inject answers name the setting and the same limit.
The first mate's fixed context is unchanged: every line is served to crewmates only.

The altered served sentences, from `node scripts/served-sentences.ts`:

Crewmate, removed or altered sentences: 0.

Crewmate, added sentences: 1, in `RIGOR_SAFETY`.

- When it answers that every key is Always allowed, the captain's setting is the yes for those keys' own use and spending, so no card asks for that; a send, deploy, publication, real data or anything others can see keeps its own consent.

First mate, removed or altered sentences: 0.
