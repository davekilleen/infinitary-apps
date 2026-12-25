# The limits a spent allowance is held for

A spent allowance on the accounts registry row,
whole (`cutOff`) or on one model (`modelHolds`),
may keep an optional `spent`:
the names of the limits a usage report showed with nothing left (`docs/quota.md`,
"A hold on one model").
A hold saved without it ends on any later report that shows room in every limit it names.
A build before it ignores the field, so there a report that leaves the spent limit out can end the hold early.
Nothing is rewritten or deleted.
The format revision stays at 1.
