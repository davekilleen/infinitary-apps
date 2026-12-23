# A refused origin names every source and the calls that pass

Outside issue #2108: first mate actions were refused for naming a visible task key as `origin`, or for leaving their source out, in turns that read a ready-start wake, a requested response or a reviewer's verdict.
The refusal of an `origin` the turn could not name said "this turn read none" whenever no read source had a name `origin` takes, though the turn had read wakes, and told the first mate to name the captain's message even when the turn held none; beside a message, the refusals sent it back and forth.
A reviewer's verdict and a requested response were held as crewmate reports for authority, yet `origin` refused the task that sent them, though its description names the reporting task key.
A reproduction found both on the reported alpha, the newest stable and main; the fix follows docs/principles.md, "A refusal carries what passes".

What changed for the first mate:

- The refusal of an `origin` the turn cannot name lists every source the turn holds: each name `origin` takes, each message of the captain's the turn holds by `ask_id`, and each wake no origin names, marked as one.
  It then offers only calls the host lets through on that turn: `origin` set to a listed name, `ask_id` set to a held message, and `ask_id` "" or `origin` left out where the checks after it take them, never a message the turn does not hold.
  It says "this turn read none" only when the turn holds no source at all.
- A reviewer's verdict, a reviewer's report that states none, a reviewer's report on a task no longer on record, and a response a crewmate was asked for name the task that sent them by id and key, as a typed report does, so `origin` takes it; where an automation leads to that task, they offer its run, as a notice about the task does.
  Their authority stays a crewmate report's: none of the captain's.

Homes: `unknownOriginRefusal` in `withAskAttribution`, which is the one home of the refusal's words, and `turnOriginOf`, which says which names each wake offers.
No prompt text or tool description changed: fixed context grows by 0 tokens, and no served sentence was removed or altered.
