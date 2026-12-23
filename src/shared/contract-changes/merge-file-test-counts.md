A revision read's `fileStats` entries may carry the optional `tests`: for a changed test file, how many tests the change added, removed and newly skipped, counted on the computer from both versions of the file, with no code lines sent.
An older computer sends no `tests`, so the merge question reads only paths, statuses and line counts, as before; an older home drops the field.
