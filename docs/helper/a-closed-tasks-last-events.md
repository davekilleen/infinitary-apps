# A closed task's last events

A computer that closed a conversation for good lets go of its events, from memory and from the outbox, once the home refuses them.
No welcome or later start sends them again (INF-2080).
A turn's end can still be on its way when its task closes, so the home gives that refusal only when it is safe.
An error heard after the close counts as that refusal only for events sent after it (`SessionHostOutbox.pump`).
For events sent before it, the home may have answered while the task was open, so that computer sends them again at once.

- **Let in.**
  As the home takes a batch that holds a turn's start, failure or end, and before it answers, it syncs the number of the newest one to `let-in.json`,
  beside the place of that stay (`PlacedLedger.keepLetIn`).
- **After the close.**
  An event sent again up to that number still has its start, failure or end kept, at that computer's own time.
  Any later event is refused and writes nothing.
  No conversation opens, and the home's own end of the turn stays as it was.
- **The refusal** waits until every event let in is in the record and on the disk (`PlacedRequests.eventsOf`).
  Until then the home answers `kept: 0`, and that computer sends its events again after its next welcome.
  Once they all are, the mark is cleared, so whatever comes next is new.
- **A gap.**
  After a restart here, that computer first sends again the batch the restart cut, alone.
  The events before it may be missing from the home's place, and may still be in that computer's outbox.
  So the home reads the computer's roster row (`PlacedSessions.letGoThere`):
  events up to its `kept` are gone and are noted as passed over, and the home asks for any later ones by its place in the answer.
  It asks once in each contact, and not after a save that failed, so a fault here is never repeated at once.
  An open task with no place saved here follows the same rule.
  A row that cannot be read, or is not there, is no word that anything is gone: nothing is passed over and the events are asked for.
  When they still do not come, the batch is only heard, and that computer keeps its events for its next welcome.
- **An older computer** names no `kept`.
  Nothing of its closed task is then passed over: the home waits for the events to come again after the next welcome.
  An open task with no place saved here starts at that computer's first batch.
- **A mark that cannot be saved** holds up no event, and the home knows it only until it restarts.
