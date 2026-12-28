A computer that runs work names the conversation a turn or a continuation ran in on its end (`turn_ended` and `continuation_ended`, `conversation`), an end it tells after a restart included, and says `null` when none ran or it does not know which.
A home without the change ignores it.
A home with it reads an end from a computer without the change by the conversation in that end's `state`, and otherwise as naming none; an end that says `null` names none whatever its `state` holds.
