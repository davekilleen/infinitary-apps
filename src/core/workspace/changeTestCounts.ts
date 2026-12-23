import type { ChangeTestCounts } from "@shared/changeFileStat";

/**
 * How many tests one changed test file gained, lost and newly skipped, read
 * from its declarations before and after the change. Only these counts leave
 * the host: the merge question may weigh "tests added, never weakened,
 * skipped or deleted" without any line of the code (docs/decision-models.md,
 * "merge"). Declarations are matched by name, so a renamed test counts as one
 * added and one removed; a skip decided at run time, such as a platform
 * guard, is a condition rather than a skip and is not counted.
 */

type Declarations = { tests: Map<string, number>; skipped: Map<string, number> };

/** Paths whose names say they hold tests, in the conventions of the common test runners. */
export function isTestPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/i.test(name) ||
    /^test_.*\.py$|_test\.(py|go)$/.test(name) ||
    /Tests?\.(swift|kt|java)$/.test(name) ||
    /_spec\.rb$/.test(name) ||
    /(^|\/)(tests?|__tests__|specs?|e2e|androidTest|Tests)\//.test(path)
  );
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;
// A runner call with an optional chain of modifiers, such as `test.skip(` or
// `it.concurrent.each(rows)(`, then the test's name as a string literal.
const SCRIPT_TEST =
  /^\s*(x?)(it|test|specify|scenario)((?:\.[A-Za-z]+(?:\((?:[^()]|\([^()]*\))*\))?)*)\s*\(\s*(["'`])((?:\\.|(?!\4)[^\\])*)\4/;
// A runner call that opens without its name: a line ending in its open
// bracket, or a table's rows starting on the same line.
const SCRIPT_OPEN =
  /^\s*(x?)(?:it|test|specify)((?:\.[A-Za-z]+(?:\((?:[^()]|\([^()]*\))*\))?)*?(?:\.each\s*\(.*|\s*\(\s*))$/;
// The line that names a waiting call: the name alone, or a table's close and then the name.
const SCRIPT_NAMED = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/;
const TABLE_CLOSED = /^\s*[\])`}]*\s*(?:as\s+const\s*)?\)\s*\(\s*$/;
const TABLE_NAMED = /^\s*[\])`}]*\s*(?:as\s+const\s*)?\)\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/;
const SCRIPT_GROUP =
  /^\s*(x?)(?:test\.)?(describe|suite|context)((?:\.[A-Za-z]+)*)\s*\(\s*(["'`])((?:\\.|(?!\4)[^\\])*)\4/;
// Modifiers that make a call something other than one test, such as a group or a hook.
const NOT_A_TEST =
  /\.(describe|step|use|extend|info|beforeEach|beforeAll|afterEach|afterAll|setTimeout|slow)\b/;
const SKIPPING = /\.(skip|todo|fixme)\b/;

function count(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Each test declared in one version of a file, by name, and those declared skipped. */
export function testDeclarations(path: string, text: string): Declarations {
  const tests = new Map<string, number>();
  const skipped = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  if (SCRIPT.test(path)) {
    // A call whose name is not on its own line, such as `it.skipIf(win)(` or
    // a table `it.each([` ... `])("name", ...)`: its modifiers wait for the
    // line that names it.
    let pending: { x: string; modifiers: string; table: boolean } | undefined;
    const declare = (x: string, modifiers: string, name: string) => {
      count(tests, name);
      if (x || SKIPPING.test(modifiers)) count(skipped, name);
      pending = undefined;
    };
    for (const line of lines) {
      const test = SCRIPT_TEST.exec(line);
      if (test && !NOT_A_TEST.test(test[3] ?? "")) {
        declare(test[1] ?? "", test[3] ?? "", test[5] ?? "");
        continue;
      }
      const opened = SCRIPT_OPEN.exec(line);
      if (opened && !NOT_A_TEST.test(opened[2] ?? "")) {
        // A table closed on its opening line, `it.each(["a", "b"])(`, names it on the next.
        const table = /\.each\b/.test(opened[2] ?? "") && !/\)\s*\(\s*$/.test(line);
        pending = { x: opened[1] ?? "", modifiers: opened[2] ?? "", table };
        continue;
      }
      if (pending?.table && TABLE_CLOSED.test(line)) {
        pending.table = false;
        continue;
      }
      // A table's rows hold strings too, so only the line closing it names it.
      const named = pending && (pending.table ? TABLE_NAMED : SCRIPT_NAMED).exec(line);
      if (pending && named) {
        declare(pending.x, pending.modifiers, named[2] ?? "");
        continue;
      }
      const group = SCRIPT_GROUP.exec(line);
      if (group && (group[1] || SKIPPING.test(group[3] ?? "")))
        count(skipped, `group: ${group[5] ?? ""}`);
    }
    return { tests, skipped };
  }
  // Languages that mark a test with an attribute or decorator before its
  // function: the marks gathered since the last declaration decide.
  let marks = "";
  for (const line of lines) {
    const trimmed = line.trim();
    // An attribute may sit on its own line or before the declaration on the same line.
    if (/^[@#]/.test(trimmed)) marks += ` ${trimmed}`;
    let name: string | undefined;
    let skip = false;
    if (path.endsWith(".py")) {
      name = /^\s*(?:async\s+)?def\s+(test\w*)\s*\(/.exec(line)?.[1];
      skip = /@(pytest\.mark\.skip|unittest\.skip)(?!if|If|Unless)\b/.test(marks);
    } else if (path.endsWith(".go")) {
      name = /^func\s+(Test\w+)\s*\(\s*\w+\s+\*testing\.T\b/.exec(line)?.[1];
    } else if (path.endsWith(".rs")) {
      const fn = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/.exec(line)?.[1];
      if (fn && /#\[(tokio::)?test\b/.test(marks)) name = fn;
      skip = /#\[ignore\b/.test(marks);
    } else if (/\.(kt|java)$/.test(path)) {
      const fn = /\b(?:fun|void)\s+`?([^`(\s]+)`?\s*\(/.exec(line)?.[1];
      if (fn && /@Test\b/.test(marks)) name = fn;
      skip = /@(Disabled|Ignore)\b/.test(marks);
    } else if (path.endsWith(".swift")) {
      const fn = /\bfunc\s+(\w+)\s*\(/.exec(line)?.[1];
      if (fn && (/^test/.test(fn) || /@Test\b/.test(marks))) name = fn;
      skip = /@Test\b[^@]*\.disabled\b/.test(marks);
    } else if (path.endsWith(".rb")) {
      const it = /^\s*(x?)(it|specify|scenario)\s*\(?\s*(["'])((?:\\.|(?!\3)[^\\])*)\3/.exec(line);
      name = it?.[4];
      skip = Boolean(it?.[1]);
    }
    if (name !== undefined) {
      count(tests, name);
      if (skip) count(skipped, name);
      marks = "";
    } else if (trimmed && !/^[@#]|^\/\/|^\/\*|^\*/.test(trimmed)) marks = "";
  }
  return { tests, skipped };
}

function gained(before: Map<string, number>, after: Map<string, number>): number {
  let total = 0;
  for (const [name, n] of after) total += Math.max(0, n - (before.get(name) ?? 0));
  return total;
}

/**
 * The counts for one changed file, or undefined when it is not a test file
 * or neither version declares a test. A missing version (an added or deleted
 * file) declares none.
 */
export function testCounts(
  path: string,
  before: string | null,
  after: string | null,
): ChangeTestCounts | undefined {
  if (!isTestPath(path)) return undefined;
  const empty: Declarations = { tests: new Map(), skipped: new Map() };
  const was = before === null ? empty : testDeclarations(path, before);
  const is = after === null ? empty : testDeclarations(path, after);
  if (!was.tests.size && !is.tests.size && !was.skipped.size && !is.skipped.size) return undefined;
  return {
    added: gained(was.tests, is.tests),
    removed: gained(is.tests, was.tests),
    skipped: gained(was.skipped, is.skipped),
  };
}
