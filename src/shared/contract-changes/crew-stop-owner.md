`inf:work:report`'s `declared.stop` carries an optional `owner`, who ends the wait: `task` (the tasks its `waitsOn` names), `firstmate`, `outside` or `captain`.
The home keeps it on the stop's saved line and refuses an owner `task` with no `waitsOn`, as it does for a crewmate on the home itself.
A home without this change drops `owner` and keeps the rest of the stop, so the task still waits in the backlog and its first mate reads the stop's why and until for who ends the wait; a computer that runs work therefore sends the stop as it is, with no refusal of its own.
The task view's `backlogStop` does not carry `owner`.
