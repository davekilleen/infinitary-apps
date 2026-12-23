# When a version joined the batch line

A change in a project's saved batch line, and a member of its batch, can carry an optional `admitted`: when that version last joined the line, in milliseconds since the epoch, beside the approval time `at` that orders the line.
An entry saved before the field has none.
An older viewer ignores the field and reads the line in approval order as before.
