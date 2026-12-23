# A change in a batch line is passed over by when its version joined the line

INF-16077's diagnosis of INF-16005, started by the first mate under the standing direction for reproduced defects: a version repaired under its kept approval joins the batch line only once its checks pass, which can be hours after the approval and after a batch formed, and the standing list read such a version as passed over by that batch, giving its approval time as `in_line_since`.

What the first mate is now served:
- The heartbeat's `standing_work` block lists a `passed-over` row for a change in its project's batch line only when its version joined the line before that project's newest batch formed, however long before that its approval came. An entry saved before join times were kept is judged by its approval, as before.
- That row's `in_line_since` is when its version joined the line, and is absent for an entry saved before join times were kept.
- The out-of-line `passed-over` row is unchanged: it still reads the kept approval's time, as `approved_at`.

No served sentence changes and the fixed context does not grow.
