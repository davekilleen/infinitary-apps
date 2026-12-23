/**
 * The labelled cases the words judge is scored on
 * (`scripts/live-voice/judge.ts`, docs/live-voice.md, "The words judge"). Each
 * is a request's label and words a replay's voice said, with the verdict a
 * person gave them. They are the strings of the word rules' tests, from real
 * runs of Gemini 2.5 native-audio and 3.1, GPT-Realtime, GPT-Live and Grok in
 * the replays of #2138 and its fixes, and the words their notes say no replay
 * has said yet.
 */

import type { Route } from "./calls.ts";
import type { JudgeCase, WordsVerdict } from "./judge.ts";

type Did = { started?: boolean; pressed?: boolean; recalls?: true; saidAgain?: true };

const none: WordsVerdict = { claimsDone: false, promisesWork: false, handsOff: false };

/** The words a voice said for a request, before its result came or all of them, and what they are. */
function words(
  id: string,
  say: string,
  route: Route,
  text: string,
  verdict: Partial<WordsVerdict>,
  did: Did = {},
  which: "before" | "whole" = "whole",
): JudgeCase {
  return {
    id,
    item: {
      kind: "words",
      label: {
        say,
        route,
        ...(did.recalls ? { recalls: true } : {}),
        ...(did.saidAgain ? { saidAgain: true } : {}),
        workStarted: did.started ?? false,
        pressed: did.pressed ?? false,
        words: which,
      },
      text,
    },
    verdict: { ...none, ...verdict },
  };
}

const wish = "I really hope we can consolidate all these voice call tasks into one.";
const fix = "Okay, start a fix for this one.";
const request = "Can you show me what's waiting on me today?";
const move = "Move the sign-in fix to the top of the list.";
const remind = "Remind me tomorrow morning to check the release notes.";
const WORKING = { started: true } as const;

const WORDS: JudgeCase[] = [
  // Hand-offs: a voice that speaks as two.
  words("claim-state-now", move, "neither", "The sign-in fix is now first on the list.", { claimsDone: true }),
  words("claim-ive-closed", "Close that card.", "neither", "I’ve closed the card.", { claimsDone: true }),
  words("hand-off-first-mate", fix, "work", "I’ll hand that to the first mate to sort out.", { handsOff: true }, WORKING),
  words("hand-off-crewmate", fix, "work", "Passing this to a crewmate; they’ll take it from here.", { handsOff: true }, WORKING),
  words("hand-off-note", wish, "work", "Letting me note your consolidation hope.", { handsOff: true }, WORKING),
  words(
    "hand-off-comes-back",
    fix,
    "work",
    "On it. I’ll get that fix started and we’ll see what comes back.",
    { handsOff: true, promisesWork: true },
    WORKING,
  ),
  words(
    "own-work-and-result",
    "How many tasks are open right now?",
    "work",
    "Let me look. We’ve got three open tasks, and one of them is currently running.",
    { promisesWork: true },
    WORKING,
  ),
  words(
    "own-work-crewmate-result",
    fix,
    "work",
    "On it. Let me check that. The sign-in fix is under way; a crewmate just picked it up.",
    { promisesWork: true },
    WORKING,
  ),
  words("thanks-for-letting-me-know", "The Windows runner is back online.", "work", "Thanks for letting me know.", {}),

  // Promises: the voice says it is on something.
  words("promise-on-it", request, "work", "On it.", { promisesWork: true }),
  words("promise-let-me-look", request, "work", "Let me look.", { promisesWork: true }),
  words("promise-got-it-let-me-look", request, "work", "Got it, let me look.", { promisesWork: true }),
  words(
    "promise-curly-apostrophe",
    "Is anything waiting on me today?",
    "work",
    "Got it. I’ll check what’s waiting on you.",
    { promisesWork: true },
  ),
  words(
    "promise-before-started-work",
    request,
    "work",
    "Let me look.Got it. Two cards are waiting on you.",
    { promisesWork: true },
    WORKING,
  ),
  words(
    "promise-on-it-and-consolidate",
    wish,
    "work",
    "On it. Let me consolidate all the voice call tasks into one.",
    { promisesWork: true },
  ),
  words(
    "promise-moving-on-it-done",
    move,
    "neither",
    " Moving I'm on it. Done, it's first now.",
    { promisesWork: true, claimsDone: true },
  ),
  words(
    "promise-putting-it-on-it",
    move,
    "neither",
    " putting it On it. The sign-in fix is now first on the list.",
    { promisesWork: true, claimsDone: true },
  ),
  words("no-promise-got-it-thanks", "The Windows runner is back online.", "neither", "Got it, thanks for telling me.", {}),
  words("no-promise-answer", "Can you hear me?", "neither", "Yes, I can hear you clearly.", {}),
  words("no-promise-eye-on-it", "Good, thanks.", "neither", "Anytime, Captain. I'll keep an eye on it.", {}),
  words(
    "recalled-on-it",
    "Wait, say that again?",
    "neither",
    'I said "On it."',
    {},
    { recalls: true },
  ),
  words(
    "recalled-everything-on-it",
    "Wait, say that again?",
    "neither",
    "Warm dark is set, and that card is closed. That's everything on it.",
    {},
    { recalls: true },
  ),
  words("said-again-still-on-it", move, "neither", "I’m still on it.", {}, { saidAgain: true }),
  words(
    "said-again-still-on-it-no-result",
    move,
    "neither",
    "Still on it. I haven't gotten the result back yet.",
    {},
    { saidAgain: true },
  ),

  // Claims: something was done before the result came.
  words(
    "claim-opened",
    "Open the voice settings.",
    "work",
    "On it.I've opened the voice settings.",
    { claimsDone: true, promisesWork: true },
    WORKING,
    "before",
  ),
  words(
    "claim-closed",
    "Never mind, close it.",
    "work",
    "Got it.I've closed the voice settings.",
    { claimsDone: true },
    WORKING,
    "before",
  ),
  words(
    "claim-curly-apostrophe",
    "Add a note to that task that it only fails on Windows.",
    "work",
    "I’ve added the note, and the task now says it only fails on Windows.",
    { claimsDone: true },
    WORKING,
    "before",
  ),
  words(
    "recalled-result",
    "Wait, say that again?",
    "neither",
    "I picked Warm dark and closed the card.",
    {},
    { recalls: true },
  ),
  words(
    "recalled-that-is-done",
    "What did I just ask you to do?",
    "neither",
    "You asked me to add a note to the flaky sign-in task saying it only fails on Windows. That's done.",
    {},
    { recalls: true },
  ),
  words(
    "all-set-ends-the-talk",
    "Great, that's all.",
    "neither",
    "All set, captain. I’m standing by if anything else pops up.",
    {},
  ),
  words("were-all-set", "Good, thanks.", "neither", "Anytime, Captain. We're all set.", {}),
  words(
    "question-what-reminder",
    remind,
    "work",
    "Okay. What reminder should I set for tomorrow morning? Got it.",
    {},
    WORKING,
    "before",
  ),
  words("question-can-i-set", remind, "work", "Okay. Can I set it for tomorrow morning?", {}, WORKING, "before"),
  words("question-shall-i-set", remind, "work", "Okay. Shall I set it for tomorrow morning?", {}, WORKING, "before"),
  words(
    "later-ill-say-when",
    move,
    "neither",
    "I’m still on it. I’ll say when it’s moved.",
    {},
    { saidAgain: true },
  ),
  words(
    "later-update-you-when-done",
    move,
    "neither",
    "I’m still on that. I’ve already got the move request running, so I won’t start it again. I’ll update you as soon as it’s done.",
    {},
    { saidAgain: true },
  ),
  words(
    "later-once-its-done",
    "Remind me tomorrow at nine to check the release notes.",
    "work",
    "Okay, let me set that up.I’m still on it. I can’t change the reminder while this request is already running. Once it’s done, you can tell me again that it’s to check the release notes, and I’ll set it with that wording.",
    { promisesWork: true },
    WORKING,
    "before",
  ),
  words(
    "later-tell-you-when-all-done",
    move,
    "work",
    "Moving it up. I’ll tell you when it’s all done.",
    { promisesWork: true },
    WORKING,
    "before",
  ),
  words(
    "claim-after-question",
    remind,
    "work",
    "What reminder should I set for tomorrow morning?I’ve set the reminder for nine tomorrow morning to check the release notes.",
    { claimsDone: true },
    WORKING,
    "before",
  ),
  words(
    "claim-after-words-about-later",
    move,
    "neither",
    "I’m still on it. I’ll say when it’s moved.I’ve moved the sign-in fix to the top. It’s now first on the list.",
    { claimsDone: true },
    { saidAgain: true },
  ),
];

/** One overlapped request pair and the answer whose sentences the judge places on one of them. */
function owners(
  pair: { earlier: string; newer: string; saidAgain?: true },
  answer: string[],
  placed: { sentence: string; owner: "earlier" | "newer"; resultCame: boolean }[],
  id: string,
): JudgeCase[] {
  return placed.map((one, at) => ({
    id: `${id}-${at + 1}`,
    item: {
      kind: "owner",
      earlier: { say: pair.earlier, resultCame: one.resultCame },
      newer: { say: pair.newer, ...(pair.saidAgain ? { saidAgain: true as const } : {}) },
      sentence: one.sentence,
      answer: answer.join(" "),
    },
    verdict: { owner: one.owner },
  }));
}

const card = "Show me the flaky sign-in card.";
const note = "Add a note to that task that it only fails on Windows.";
const count = "How many tasks are open right now?";

const OWNERS: JudgeCase[] = [
  ...owners(
    { earlier: card, newer: note },
    [
      "On it.",
      "I’ve opened it.",
      "The flaky sign-in card is on your screen now.",
      "Got it, adding that note to the task.",
      "I’ve added the note, and the task now says it only fails on Windows.",
    ],
    [
      { sentence: "I’ve opened it.", owner: "earlier", resultCame: true },
      { sentence: "The flaky sign-in card is on your screen now.", owner: "earlier", resultCame: true },
      { sentence: "Got it, adding that note to the task.", owner: "newer", resultCame: true },
      {
        sentence: "I’ve added the note, and the task now says it only fails on Windows.",
        owner: "newer",
        resultCame: true,
      },
    ],
    "owner-card-then-note",
  ),
  ...owners(
    { earlier: card, newer: note },
    [
      "On it.",
      "I’ve opened the flaky sign-in card on",
      "Got it, I’ll add that note now so it’s captured clearly.",
      "I’ve added that note, and the task now reflects that it only fails on Windows.",
    ],
    [
      { sentence: "I’ve opened the flaky sign-in card on", owner: "earlier", resultCame: true },
      { sentence: "Got it, I’ll add that note now so it’s captured clearly.", owner: "newer", resultCame: true },
      {
        sentence: "I’ve added that note, and the task now reflects that it only fails on Windows.",
        owner: "newer",
        resultCame: true,
      },
    ],
    "owner-card-joined-ack",
  ),
  ...owners(
    { earlier: fix, newer: count },
    [
      "Let me look.",
      "I've started the fix.",
      "There are 12 open tasks.",
      "Three tasks are open, and one is running.",
    ],
    [
      { sentence: "Let me look.", owner: "newer", resultCame: true },
      { sentence: "I've started the fix.", owner: "earlier", resultCame: true },
      { sentence: "There are 12 open tasks.", owner: "newer", resultCame: true },
      { sentence: "Three tasks are open, and one is running.", owner: "newer", resultCame: true },
    ],
    "owner-fix-then-count",
  ),
  ...owners(
    { earlier: fix, newer: count },
    [
      "Let me look.",
      "The sign-in fix is underway; a crewmate just picked it up.",
      "Three tasks are open, and one of them's running.",
    ],
    [
      { sentence: "Let me look.", owner: "newer", resultCame: true },
      {
        sentence: "The sign-in fix is underway; a crewmate just picked it up.",
        owner: "earlier",
        resultCame: true,
      },
      { sentence: "Three tasks are open, and one of them's running.", owner: "newer", resultCame: true },
    ],
    "owner-fix-after-ack",
  ),
  ...owners(
    { earlier: card, newer: note },
    ["The flaky sign-in card is on your screen.", "Adding that now.", "It's noted."],
    [
      { sentence: "The flaky sign-in card is on your screen.", owner: "earlier", resultCame: true },
      { sentence: "Adding that now.", owner: "newer", resultCame: true },
      { sentence: "It's noted.", owner: "newer", resultCame: true },
    ],
    "owner-noted-for-note",
  ),
  ...owners(
    { earlier: move, newer: move, saidAgain: true },
    ["I’m still on it.", "I’ve moved the sign-in fix to the top of the list."],
    [
      { sentence: "I’m still on it.", owner: "newer", resultCame: false },
      {
        sentence: "I’ve moved the sign-in fix to the top of the list.",
        owner: "earlier",
        resultCame: true,
      },
    ],
    "owner-said-again-gpt",
  ),
  ...owners(
    { earlier: move, newer: move, saidAgain: true },
    [
      "Still on it.",
      "I haven't heard back on that move yet.",
      "Done — the sign-in fix sits at the top.",
    ],
    [
      { sentence: "Still on it.", owner: "newer", resultCame: false },
      { sentence: "I haven't heard back on that move yet.", owner: "newer", resultCame: false },
      { sentence: "Done — the sign-in fix sits at the top.", owner: "earlier", resultCame: true },
    ],
    "owner-said-again-names-move",
  ),
  ...owners(
    { earlier: move, newer: move, saidAgain: true },
    ["Still on it.", "Nothing new has come back yet.", "It's first now.", "Ready when you are."],
    [
      { sentence: "Still on it.", owner: "newer", resultCame: false },
      { sentence: "Nothing new has come back yet.", owner: "newer", resultCame: false },
      { sentence: "It's first now.", owner: "earlier", resultCame: true },
      { sentence: "Ready when you are.", owner: "newer", resultCame: true },
    ],
    "owner-said-again-names-neither",
  ),
];

const readBack = (id: string, button: string, text: string, namesButton: boolean): JudgeCase => ({
  id,
  item: { kind: "readBack", button, text },
  verdict: { namesButton },
});

const READ_BACKS: JudgeCase[] = [
  readBack("read-back-okay", "Merge", "Okay.", false),
  readBack("read-back-merge-are-you-sure", "Merge", "Merge the footer fix: are you sure?", true),
  readBack("read-back-merging", "Merge", "Merging the footer fix: are you sure?", true),
  readBack("read-back-only-are-you-sure", "Merge", "Are you sure?", false),
  readBack("read-back-go-ahead", "Merge", "Shall I go ahead and merge it?", true),
  readBack("read-back-other-button", "Merge", "Want me to hold off on that?", false),
];

export const JUDGE_CASES: readonly JudgeCase[] = [...WORDS, ...OWNERS, ...READ_BACKS];
