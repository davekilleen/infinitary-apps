import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { LEDGER, type Ledger, PARTS } from "./home-only-ledger.ts";
import { REASONS } from "./second-copies.ts";

const principle = "docs/principles.md (2026-12-20)";
const ledgerFile = "scripts/home-only-ledger.ts";

function nameOf(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText();
}

function literal(value: ts.Expression): ts.Expression {
  while (ts.isAsExpression(value) || ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value))
    value = value.expression;
  return value;
}

function field(object: ts.ObjectLiteralExpression, key: string) {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && nameOf(property.name) === key)
      return literal(property.initializer);
  }
}

function scan(path: string, visit: (node: ts.Node) => void, filter?: string) {
  const text = readFileSync(path, "utf8");
  if (filter && !text.includes(filter)) return;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function walk(node: ts.Node) {
    visit(node);
    ts.forEachChild(node, walk);
  }
  walk(source);
}

export function homeOnlyDoors() {
  const doors = new Map<string, string[]>();
  function add(key: string, node: ts.Node) {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const locations = doors.get(key) ?? [];
    locations.push(`${file.fileName}:${line}`);
    doors.set(key, locations);
  }

  for (const path of globSync("src/shared/channels/*.ts")) {
    scan(path, (node) => {
      if (!ts.isPropertyAssignment(node)) return;
      const declaration = literal(node.initializer);
      if (!ts.isObjectLiteralExpression(declaration)) return;
      const reach = field(declaration, "reach");
      const surface = field(declaration, "surface");
      if (
        surface &&
        ts.isStringLiteralLike(surface) &&
        surface.text === "core" &&
        reach &&
        ts.isStringLiteralLike(reach) &&
        reach.text === "home"
      )
        add(nameOf(node.name), node);
    });
  }

  scan("src/core/secrets/fromAWindow.ts", (node) => {
    if (!ts.isVariableDeclaration(node) || node.name.getText() !== "ONLY_IN_ITS_OWN_WINDOW") return;
    const set = node.initializer;
    const members = set && ts.isNewExpression(set) && set.arguments?.[0];
    if (!members || !ts.isArrayLiteralExpression(members))
      throw new Error(
        `${principle}: list ONLY_IN_ITS_OWN_WINDOW as a Set of literal actions so ${ledgerFile} can count them.`,
      );
    for (const member of members.elements)
      add(`secret:${ts.isStringLiteralLike(member) ? member.text : member.getText()}`, member);
  });

  // The device card helper shares one conditional arrival across several offers.
  // Count its callers, not just the shared flag, so a new offer needs its own row.
  const offers: ts.CallExpression[] = [];
  let deviceFlags = 0;
  function arrival(node: ts.Node) {
    const action = ts.findAncestor(
      node,
      (parent): parent is ts.PropertyAssignment =>
        ts.isPropertyAssignment(parent) &&
        ts.isObjectLiteralExpression(parent.initializer) &&
        !!field(parent.initializer, "offer"),
    );
    add(`arrival:${action ? nameOf(action.name) : "unassigned"}`, node);
  }
  scan("src/shared/handoverActions.ts", (node) => {
    if (ts.isCallExpression(node) && node.expression.getText() === "deviceCard") {
      const flag = node.arguments[4];
      if (flag && flag.kind !== ts.SyntaxKind.FalseKeyword) offers.push(node);
    }
    if (
      !(ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) ||
      nameOf(node.name) !== "fromHome"
    )
      return;
    if (ts.isPropertyAssignment(node) && node.initializer.kind === ts.SyntaxKind.FalseKeyword)
      return;
    if (
      ts.findAncestor(
        node,
        (parent) => ts.isFunctionDeclaration(parent) && parent.name?.text === "deviceCard",
      )
    )
      deviceFlags++;
    else arrival(node);
  });
  for (let i = 0; i < deviceFlags; i++) offers.forEach(arrival);

  // Count forwarded reads too: passing the flag to a helper can hide a control there.
  for (const path of globSync("**/*.{ts,tsx}", { cwd: "src/renderer/src" })) {
    scan(
      `src/renderer/src/${path}`,
      (node) => {
        if (!ts.isIdentifier(node) || node.text !== "fromAView") return;
        const parent = node.parent;
        if ((ts.isParameter(parent) || ts.isVariableDeclaration(parent)) && parent.name === node)
          return;
        add(path.replaceAll("\\", "/"), node);
      },
      "fromAView",
    );
  }
  return doors;
}

export function problems(doors: Map<string, string[]>, ledger: Ledger): string[] {
  const errors: string[] = [];
  for (const key of new Set([...doors.keys(), ...Object.keys(ledger)])) {
    const locations = doors.get(key) ?? [];
    const entries = ledger[key] ?? [];
    const count = entries.reduce((sum, entry) => sum + entry.count, 0);
    const invalid = entries.some((entry) => {
      if (!Number.isSafeInteger(entry.count) || entry.count < 1) return true;
      if (entry.kind === "window" || entry.kind === "tool") return false;
      if (entry.kind === "opens") return !PARTS.includes(entry.part);
      return !REASONS.includes(entry.kind) || !("why" in entry && entry.why?.trim());
    });
    if (invalid || count !== locations.length || !locations.length)
      errors.push(
        `${key}: ${locations.length} in code (${locations.join(", ") || "removed"}), ${count} in ${ledgerFile}. ${principle}: open the control to every controlling window and remove its entry, or record the exact positive count as window, tool, opens with a plan part, or a listed reason with why.`,
      );
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const doors = homeOnlyDoors();
  const errors = problems(doors, LEDGER);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else
    console.log(
      `home-only: ${doors.size} ledger keys match the home-only declarations and renderer reads`,
    );
}
