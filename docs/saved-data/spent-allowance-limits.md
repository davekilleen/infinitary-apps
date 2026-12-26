# The limits a spent allowance is held for

A spent allowance on the accounts registry row,
whole (`cutOff`) or on one model (`modelHolds`),
may keep an optional `spent`:
the names of the limits a usage report showed with nothing left (`docs/quota.md`,
"A hold on one model").
An Antigravity model hold saved without it waits until its reset,
unless a repeat refusal at the same reset records the spent limits,
after which a report naming each of them with room can end it early.
An Antigravity account-wide hold without saved limit names instead compares the new report's lowest remaining allowance with the reading kept with the hold.
An older build ignores the field, so there a report that leaves the spent limit out can still end the hold early.
Nothing is rewritten or deleted.
The format revision stays at 1.
