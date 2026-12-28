# Away-computer and refused-review crew lines name times, never ages

From issue #1208, a report that wakes resend data whose only change is its age text.
After `field-level-changes.md` dated started tasks in the backlog and switched change blocks to changed fields, two crew-row fields still said how long ago something happened, so each sent its field again whenever that displayed age changed:

- `away` on a started task running on a computer out of reach with a commit brought home (`ComputerMoves.awayFact`), which moved every minute in its first hour, every hour up to two days, and daily after. In the first mate's context it now says `brought here at` and the ISO timestamp.
- `review` on Careful work waiting on a review whose start was refused (`carefulReviewStatus`), which moved every minute in its first day and every hour after. In the first mate's context it now says `has waited since` the ISO timestamp, `when its start was first refused`.

A fresh `crew_status` read still gives the elapsed age for both lines. One-time wakes (`unstartedReviewWords`) keep their elapsed wait, and the person-facing move confirmation (`leftBehindSaid`) keeps its relative age.
The first mate's served prompt and tools are unchanged, so the fixed context does not grow.
