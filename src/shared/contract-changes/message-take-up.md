Adds the `firstmate_take_up` event on `inf:event`: a message sent while a turn ran, first with what it waits behind and since when that turn runs, then with the time the first mate read it.
Adds the optional `takeUp` to each round of `inf:conversation:last-turn`, so a window that opens during the wait shows it too.
A view without the change ignores an event type it does not know, so it shows Working… until the reply as before.
