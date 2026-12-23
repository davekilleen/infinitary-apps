import { describe, expect, it } from "vitest";
import { testCounts } from "./changeTestCounts";

// Intent: the merge question learns, per changed test file, how many tests declared by
// name a change added, removed and newly marked skipped, so it can judge a deleted or
// skipped declared test without any code line (docs/decision-models.md, "merge").

const before = `import { describe, expect, it } from "vitest";

describe("command rows", () => {
  it("lists every window command but search itself, in the catalog's order", () => {
    expect(rows()).toHaveLength(27);
  });

  it("shows and finds a command by the label the window gives it", () => {
    expect(find("Share")).toBeDefined();
  });

  it.skipIf(process.platform === "win32")(
    "opens the shell keys on a Mac",
    () => {},
  );
});
`;

describe("testCounts on a script test file", () => {
  it("counts a repaired assertion as no test added, removed or skipped", () => {
    const after = before.replace("toHaveLength(27)", "toHaveLength(28)");
    expect(testCounts("src/renderer/src/app/commandRows.test.ts", before, after)).toEqual({
      added: 0,
      removed: 0,
      skipped: 0,
    });
  });

  it("counts a test turned into it.skip as newly skipped", () => {
    const after = before.replace('it("shows and finds', 'it.skip("shows and finds');
    expect(testCounts("src/renderer/src/app/commandRows.test.ts", before, after)).toEqual({
      added: 0,
      removed: 0,
      skipped: 1,
    });
  });

  it("counts a deleted test as removed and a new one as added", () => {
    const after = before.replace(
      `  it("shows and finds a command by the label the window gives it", () => {
    expect(find("Share")).toBeDefined();
  });`,
      `  test("lists Share card as a link row", () => {
    expect(find("Share card as a link")).toBeDefined();
  });`,
    );
    expect(testCounts("src/renderer/src/app/commandRows.test.ts", before, after)).toEqual({
      added: 1,
      removed: 1,
      skipped: 0,
    });
  });

  it("names a test whose name sits on the line after a run-time condition, and counts that condition as no skip", () => {
    const after = before.replace(
      '"opens the shell keys on a Mac"',
      '"opens the shell keys on a Mac or Linux"',
    );
    expect(testCounts("tests/e2e/shell-keys.spec.ts", before, after)).toEqual({
      added: 1,
      removed: 1,
      skipped: 0,
    });
  });

  it("reads a table test's name from the line that closes its rows", () => {
    const table = `it.each([
  ["src/core/tasks/taskGraph.ts", "src/core/tasks/taskLinkWrites.ts"],
])("selects every test an edit to %s selects", (from, to) => {});
`;
    expect(testCounts("tests/unit-reach.test.ts", "", table)).toEqual({
      added: 1,
      removed: 0,
      skipped: 0,
    });
  });

  it("counts every test of an added file as added and of a deleted file as removed", () => {
    expect(testCounts("src/core/a.test.ts", null, before)).toEqual({
      added: 3,
      removed: 0,
      skipped: 0,
    });
    expect(testCounts("src/core/a.test.ts", before, null)).toEqual({
      added: 0,
      removed: 3,
      skipped: 0,
    });
  });

  it("counts a skipped group as one newly skipped", () => {
    const after = before.replace('describe("command rows"', 'describe.skip("command rows"');
    expect(testCounts("src/renderer/src/app/commandRows.test.ts", before, after)).toEqual({
      added: 0,
      removed: 0,
      skipped: 1,
    });
  });
});

describe("testCounts in other languages", () => {
  it("reads a Swift Testing test declared on its attribute's line", () => {
    const swift = `struct PhonePushTests {
    @MainActor @Test(.timeLimit(.minutes(1))) func aDeferredTapOpensItsCardAfterTheFirstRead() async throws {
    }
}
`;
    expect(
      testCounts(
        "ios/Infinitary/InfinitaryKit/Tests/InfinitaryKitTests/PhonePushTests.swift",
        "struct PhonePushTests {}\n",
        swift,
      ),
    ).toEqual({ added: 1, removed: 0, skipped: 0 });
  });

  it("counts a Kotlin test given @Ignore as newly skipped", () => {
    const kotlin = `class PhoneScreensTest {
    @Test
    fun homeShowsTheCard() {}
}
`;
    const ignored = kotlin.replace("    @Test\n", "    @Ignore\n    @Test\n");
    expect(testCounts("android/app/src/test/kotlin/PhoneScreensTest.kt", kotlin, ignored)).toEqual({
      added: 0,
      removed: 0,
      skipped: 1,
    });
  });

  it("counts a pytest skip mark but not a skipif condition", () => {
    const py = "def test_reads_rows():\n    pass\n\ndef test_writes_rows():\n    pass\n";
    const after = py
      .replace("def test_reads_rows", '@pytest.mark.skip(reason="flaky")\ndef test_reads_rows')
      .replace(
        "def test_writes_rows",
        '@pytest.mark.skipif(sys.platform == "win32", reason="posix")\ndef test_writes_rows',
      );
    expect(testCounts("tests/test_rows.py", py, after)).toEqual({
      added: 0,
      removed: 0,
      skipped: 1,
    });
  });

  it("counts a Go test removed and a Rust test ignored", () => {
    const go = "func TestReadsRows(t *testing.T) {}\n\nfunc TestWritesRows(t *testing.T) {}\n";
    expect(testCounts("rows_test.go", go, "func TestReadsRows(t *testing.T) {}\n")).toEqual({
      added: 0,
      removed: 1,
      skipped: 0,
    });
    const rust = "#[test]\nfn reads_rows() {}\n";
    expect(testCounts("tests/rows.rs", rust, "#[test]\n#[ignore]\nfn reads_rows() {}\n")).toEqual({
      added: 0,
      removed: 0,
      skipped: 1,
    });
  });
});

describe("testCounts on files that are not tests", () => {
  it("gives no counts for source files or test helpers that declare no test", () => {
    expect(testCounts("src/core/workspace/git.ts", null, before)).toBeUndefined();
    expect(
      testCounts("tests/helpers/gitHttpHost.ts", "export const a = 1;\n", "export const a = 2;\n"),
    ).toBeUndefined();
  });
});
