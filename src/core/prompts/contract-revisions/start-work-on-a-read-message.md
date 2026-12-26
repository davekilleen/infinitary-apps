# Work may name a message read before its own step

The captain chose to let the first mate start work on any message it has already read.
A message can wait for its own step while the first mate handles clicks, reports and answers ahead of it, and the first mate reads it meanwhile with `open_work`.
In one recorded stretch `ask_id` refused seven starts naming such a message within 11 minutes, each after its words had been served, and the work began when the message's own step came, 20 minutes after it was sent.

What the first mate is now told, each in its one home:

- The refusal of `spawn_crewmate`, `create_task`, `steer_crewmate` and a start-only `update_task start_now` for a waiting message it has not read names the `open_work` read that lets the call pass.
  Once the words were read, whole by `ask`, uncut in a list row, or by a step that failed, the call goes through.
- The refusal of every other tool for a waiting message says its own step answers it, and that before that step only work may name it.
- `message_work`, a context fact of one input: for a parked message this input serves that an earlier step already acted on, where its answer stands and the work begun for it, with a note to do only what is still left.
- The `open_asks` rows, and `open_work`'s rows, of a message in a turn or waiting for one list its work as every other row does.

No tool description or prompt sentence changes, so the fixed context does not grow; `message_work` costs about 100 tokens in an input that has one.
Which message the work serves stays the first mate's judgment, and naming one gives no authority.
