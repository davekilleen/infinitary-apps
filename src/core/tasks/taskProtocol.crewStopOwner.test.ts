import { taskBoardSchema } from "@shared/tasks";
import { describe, expect, it } from "vitest";
import { taskProtocolFixture } from "../../../tests/helpers/taskProtocol";
import { seedTask } from "./seedTask";

/**
 * A crew stop's owner (INF-15889's approved plan, part wait-owner) stays on
 * its saved line and out of the task view: the view's stop schema is strict,
 * so a phone or window built before owners would refuse a board whose stop
 * held one (docs/saved-data-compatibility.md, "A crew stop's owner").
 */
describe("a crew stop's owner in the task view", () => {
  it("shows the stop's who, why and until, and leaves its owner on the saved line", () => {
    const f = taskProtocolFixture();
    seedTask(f.tasks, { id: "review", title: "Review outside pull request #519", status: "idle" });
    const moved = f.tasks.starts.setQueued("review", "unqueue-task", {
      actor: "crewmate",
      reason: "CONTRIBUTING.md says the review waits for the accepted label",
      stop: {
        by: "crewmate",
        why: "CONTRIBUTING.md says the review waits for the accepted label",
        until: "pull request #519 carries the accepted label",
        owner: "outside",
      },
    });
    if (!moved.ok || !moved.changed) throw new Error("the stop did not move it");
    const board = taskBoardSchema.parse(f.protocol.board());
    expect(board.tasks.find((task) => task.id === "review")?.backlogStop).toEqual({
      by: "crewmate",
      why: "CONTRIBUTING.md says the review waits for the accepted label",
      until: "pull request #519 carries the accepted label",
    });
    const record = f.tasks.get("review");
    expect(record && f.tasks.starts.crewStopOf(record)?.owner).toBe("outside");
    f.protocol.dispose();
    f.db.close();
  });
});
