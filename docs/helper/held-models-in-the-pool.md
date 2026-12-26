# A held model in a computer's pool

The home routes a task that runs on another computer among that computer's own sign-ins (`docs/helper.md`, "A task's model").
A model an account there holds alone (`docs/quota.md`,
"A hold on one model") reads as no room in that pool until the hold's reset,
and the account's other models keep the room they were read with (`heldReadings`,
`src/core/routing/computerPool.ts`).
The hold counts even where nothing was read of the account's allowance.
For a new start, a worker that takes `model-hold-at-open` checks its bound account just before opening.
If the allowance is held, it answers `modelHeld` with `notOpened` so the home can route again.
