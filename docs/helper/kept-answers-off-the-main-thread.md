# Kept answers, begun marks and places off the main thread

The home writes and syncs a task's kept answers (`calls.jsonl`) and begun marks (`begun.jsonl`) in the thread pool, never on its main thread (`AppendLog.appendAway`, `src/core/storage/appendLog.ts`).
The write waits there as well as the sync, because on macOS a write that makes a file longer waits for any sync under way on that disk, another program's included, for up to seconds.
The home's place in the task's events (`state.json`) is saved there too, unsynced (`PlacedLedger.keepPlace`, `src/core/storage/awayFile.ts`).

- **In order.**
  Each file's lines are written in the order they were asked.
  While a begun mark waits for the disk, the task's callbacks asked after it and its events sent after it wait too, so each starts in the order it came (`PlacedLedger.begin`, `allBegun`).
- **A rewrite takes its turn.**
  Clearing words from outside writes `calls.jsonl` again in place,
  so it runs among the answers' writes and none is written while it runs (`PlacedLedger.rewriteCalls`):
  one written between its last look at the file and its rename would be lost.
- **A place is written over the one before it.**
  One write, always of the same 64 bytes, covers the whole earlier place, so a stop leaves one or the other and never part of each.
  Making a new file and renaming it waits for a sync under way, as a write that makes a file longer does; writing over the file seldom does, so a crash seldom finds the older place.
  A power cut can still find the older one, and the home then takes up what that computer has let go of (`place-the-home-lost.md`).
- **A place is saved before it is told.**
  The other computer lets go of each event it is told is kept, so a batch of events is answered only once the place it reached is in the file (`PlacedRequests.events`).
  A place that could not be saved is not told as kept, so the events stay there and go again after a restart here.
  A place taken up from that computer's count stays marked as one (`counted`) until it is in the file too.
- **A folder set aside.**
  An answer or a place still waiting when its folder is set aside, or when its stay ends, goes where the folder went, never into what is kept at the old place next (`PlacedLedger.setAside`, `left`).
- **A quit.**
  The home's quit, and its move to another computer, waits until every answer and place is in its file (`PlacedSessions.answersWritten`).
- **A crash.**
  The home can crash after a callback's change and before its answer is in the file, as it can during the change itself.
  Asked again, that callback gets the begun mark's warning that the change may already be done.
