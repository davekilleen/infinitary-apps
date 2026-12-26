# What may run on the UI thread

Android keeps the rules `docs/ios.md`,
"What may run on the main thread",
gives with their reasons:
when something arrives or a choice is sent,
the UI thread only takes in values worked out elsewhere,
and a card on screen draws again only when it changes.

- `PhoneFrame.decode` parses a frame and decodes its payload on a worker thread,
  works out each new card's title,
  labels and endings there (`PhoneCardWorded`),
  and keeps a card equal to the one the session holds.
- A card's page is skipped only while everything it takes is the same object,
  since Compose compares the kit's classes by identity:
  the session shows an equal card as the object it already showed,
  with the phone's own changes on their way folded in (`PhoneIntentFold.cards`),
  and the workspace hands each page the same link actions (`CardOpeners`) for as long as it shows.
- A page reads its own part of a session record through `collectPart`, never the whole record: each record holds every card's words, notes, threads or tasks and changes with any of them.
  A composable that shows one card's thread, one task's key or whether anything is there reads exactly that.
- The workspace holds the project focus as one object whose parts tell their readers apart (`ProjectFocus`),
  and its stage as a list that changes only when a card on it does,
  so a task update that moves no count or card on screen draws neither the workspace nor a card's page.
- A new card widens the pager's pill by its "N new",
  so the workspace reads whether the pill and the message box share a row,
  never the width that decides it,
  and a card's bar reads the pager's count only while it shows it.
- The app changes the widget's record one change at a time on a thread of its own,
  in the order they were asked (`PhoneGlanceSaves`),
  since Android Keystore can keep its caller waiting:
  facts still waiting when newer ones come are never written,
  and a removal is never followed by an older save.
  A push's message is held open until its facts are kept, since Android may end the process once it returns.

`PhoneArrivalDrawsTest` counts the draws of the workspace and of each card's page (`LocalDrawn`) in the row and in Swipe to decide's deck:
a task update,
an activity line and a message on another card draw neither,
a new card draws the workspace and not the page on screen,
and a message on the card on screen or a change to it draws its page.
`PhoneBoardTest` counts the bodies Tasks reads on a record of 1,715 tasks:
each card put aside once,
for its own task.
`PhoneGlanceSavesTest` runs every order of up to four changes to the widget's record against the record the same changes made at once would leave.
The timed run on request is the `cardArrives` and `choiceSent` journeys of `android/benchmark`,
on a list of 46 open cards,
0.93 MB (`docs/android-build.md`,
"Frame timing");
take it on the build before a change and the build after it,
back to back on the same emulator,
and hold each to 16.7 ms.
