# A policy source that keeps its last reading while it gets no answer

A `read` policy source on a computer gains two optional fields: `notAnsweringSince`, since when its reads have got no answer, and `heldUntil`, until when its last answered reading applies.
They ride wherever a computer's policy does: the `inf:policy` push and read, and each computer's report to its home.
An older side reads such a source as an ordinary read source and applies the same values, since it leaves out fields it does not know; a newer side reads an older side's source with neither field as read.
