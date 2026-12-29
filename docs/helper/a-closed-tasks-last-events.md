# A closed task's last events

A computer that closed a conversation for good lets go of its events, from memory and from the outbox, once the home refuses them.
No welcome or later start sends them again (INF-2080).
A turn's end can still be on its way when its task closes, so the home gives that refusal only when it is safe.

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
  After a restart here the batch it cut can come again alone, past events the home had not kept.
  The home asks for those once, by its place in the answer, and reads them as lost there if the same batch comes back.
- **A mark that cannot be saved** holds up no event, and the home knows it only until it restarts.
