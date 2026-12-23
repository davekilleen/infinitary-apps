import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { unclampedQos } from "../../../tests/helpers/unclampedQos";
import { changeFileStats } from "./changeFileStats";
import { APP_GIT_EMAIL, APP_GIT_NAME } from "./git";

vi.mock("../utilityQos", async (importOriginal) => unclampedQos(importOriginal));

// Measured at 86 ms; five times that rounds up to the 5 s floor.
vi.setConfig({ testTimeout: 5_000 });

const git = (dir: string, args: string[]) =>
  execFileSync(
    "git",
    ["-C", dir, "-c", `user.name=${APP_GIT_NAME}`, "-c", `user.email=${APP_GIT_EMAIL}`, ...args],
    { encoding: "utf8" },
  ).trim();

// The merge question reads, for each changed test file, the tests the change
// added, removed and newly skipped, counted by the computer holding the copy
// through the same read that serves file stats (the batch-repair merge plan,
// INF-15301's merge-question-test-facts part).
describe("changeFileStats test counts", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function repo() {
    vi.stubEnv("HOME", scratchDir("change-file-stats-home-"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const dir = mkdtempSync(join(tmpdir(), "change-file-stats-"));
    dirs.push(dir);
    git(dir, ["init", "-q", "-b", "main"]);
    return dir;
  }

  it("counts a deleted and a skipped test on the test file and nothing on the docs beside it", async () => {
    const dir = repo();
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "docs"));
    writeFileSync(
      join(dir, "src/sum.test.ts"),
      [
        'it("adds two numbers", () => {});',
        'it("adds a negative number", () => {});',
        'it("adds zero", () => {});',
        "",
      ].join("\n"),
    );
    writeFileSync(join(dir, "docs/sum.md"), "Sum adds numbers.\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "base"]);
    git(dir, ["checkout", "-q", "-b", "fix"]);
    writeFileSync(
      join(dir, "src/sum.test.ts"),
      ['it("adds two numbers", () => {});', 'it.skip("adds zero", () => {});', ""].join("\n"),
    );
    writeFileSync(join(dir, "docs/sum.md"), "Sum adds two numbers.\n");
    git(dir, ["commit", "-q", "-am", "fix"]);

    const stats = await changeFileStats(dir, "main", git(dir, ["rev-parse", "HEAD"]));

    expect(stats).toEqual([
      { path: "docs/sum.md", status: "M", added: 1, deleted: 1 },
      {
        path: "src/sum.test.ts",
        status: "M",
        added: 1,
        deleted: 2,
        tests: { added: 0, removed: 1, skipped: 1 },
      },
    ]);
  });
});
