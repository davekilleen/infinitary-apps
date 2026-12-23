import { servedNumber } from "@shared/i18n/format";
import { z } from "zod";

/**
 * One translator for every zod schema refusal an agent can meet
 * (INF-9094, "A refusal carries what passes"). Turns zod issues into plain
 * sentences naming each parameter path (`parts[0].goal`), what came (length,
 * count, size or type), and what passes (the bound, the enum's values, the
 * required field, or a pattern in words with one example). Never prints JSON,
 * reports every fault rather than only the first, and folds repeated faults
 * on sibling array items into one sentence. A size zod measured on a value of
 * the wrong type is no fault of its own: its bound joins that type fault, in
 * the expected type's unit (`foldTypeBounds`).
 */

export type ZodRefusalOptions = {
  /** The raw value passed to the schema, so the refusal can state what came. */
  input?: unknown;
  /** Parameter name prefix prepended to each issue path (e.g. "parts" or ["story"]). */
  prefix?: string | readonly PropertyKey[];
  /** Label used when an issue's full path is empty. Defaults to "the input". */
  root?: string;
  /** Map internal schema field names back to tool parameter names (e.g. requestId -> request_id). */
  rename?: Readonly<Record<string, string>>;
};

type RawIssue = z.core.$ZodIssue & {
  origin?: string;
  maximum?: number;
  minimum?: number;
  inclusive?: boolean;
  exact?: boolean;
  expected?: string;
  format?: string;
  pattern?: string;
  values?: readonly unknown[];
  options?: readonly unknown[];
  keys?: readonly string[];
  errors?: readonly (readonly RawIssue[])[];
};

type FlatIssue = {
  issue: RawIssue;
  fullPath: readonly PropertyKey[];
  found: boolean;
  value: unknown;
  missing: boolean;
  sig: string;
  /** The expected type's own size bounds, in its unit, for a value that failed its type. */
  typeBounds?: readonly TypeBound[];
};

type TypeBound = { kind: "big" | "small"; words: string };

const KNOWN_PATTERNS: readonly { test: (source: string) => boolean; words: string }[] = [
  {
    test: (s) => s === "^[a-z0-9]+(?:-[a-z0-9]+)*$",
    words: 'lowercase letters, digits and hyphens, such as "save-row"',
  },
  {
    test: (s) => s === "^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$",
    words: 'letters, digits and hyphens, such as "INF-123"',
  },
  {
    test: (s) =>
      s === "^[A-Za-z0-9_-]+$" ||
      s === "^[a-zA-Z0-9_-]+$" ||
      /^\^\[A-Za-z0-9_-\]\{\d+,\d+\}\$$/.test(s),
    words: 'letters, digits, hyphens and underscores, such as "save_row-1"',
  },
  {
    test: (s) =>
      s === "^[0-9a-f]{40}$" ||
      s === "^[0-9a-f]{40}(?:[0-9a-f]{24})?$" ||
      s === "^[a-f0-9]{40,64}$" ||
      s === "^[0-9a-f]{40,64}$",
    words:
      'a full 40-character lowercase hex commit id, such as "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"',
  },
  {
    test: (s) => s === "^[0-9a-f]{64}$",
    words:
      'a 64-character lowercase hex SHA-256 digest, such as "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"',
  },
  {
    test: (s) => s === "^[^\\r\\n]*$" || s === "^[^\\r\\n\\u2028\\u2029]+$",
    words: 'one line with no line breaks, such as "Run the migration"',
  },
  {
    test: (s) => s === "\\S",
    words: 'non-blank text, such as "Checked locally"',
  },
  {
    test: (s) => s === "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$" || s === "^\\d+\\.\\d+\\.\\d+$",
    words: 'a semantic version, such as "1.4.0"',
  },
  {
    test: (s) => s === "^#[0-9a-fA-F]{6}$",
    words: 'a six-digit hex color, such as "#3b82f6"',
  },
  {
    test: (s) => s === "^[^/]+\\/.+$",
    words: 'provider/model, such as "anthropic/claude-sonnet-4-5"',
  },
  {
    test: (s) => s === "^([01]\\d|2[0-3]):[0-5]\\d$",
    words: 'a 24-hour clock time, such as "09:30"',
  },
  {
    test: (s) => s === "^[a-z0-9-]+$" || /^\^\[a-z0-9-\]\{\d+,\d+\}\$$/.test(s),
    words: 'lowercase letters, digits and hyphens, such as "my-item"',
  },
  {
    test: (s) => s === "^own-[a-z0-9-]{1,36}$",
    words: '"own-" followed by lowercase letters, digits and hyphens, such as "own-midnight"',
  },
  {
    test: (s) => s === "^[A-Za-z][A-Za-z0-9]*$",
    words: 'a letter followed by letters and digits, such as "rulesCount"',
  },
];

const MAX_ENUM_LISTED = 12;
const ENUM_HEAD = 8;
const zodDefaultMessage = z.locales.en().localeError;

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** Format a zod path in the tool's parameter names: `["parts", 0, "goal"]` -> `parts[0].goal`. */
export function formatZodPath(
  path: readonly PropertyKey[],
  root = "the input",
  wildcard = false,
): string {
  if (path.length === 0) return root;
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += wildcard ? "[*]" : `[${segment}]`;
    } else {
      const key = String(segment);
      out = out.length === 0 ? key : `${out}.${key}`;
    }
  }
  return out;
}

function lookupInput(
  input: unknown,
  hasInput: boolean,
  path: readonly PropertyKey[],
): { found: true; value: unknown } | { found: false } {
  if (!hasInput) return { found: false };
  let cur: unknown = input;
  for (let i = 0; i < path.length; i++) {
    const segment = path[i];
    if (cur === null || cur === undefined || typeof cur !== "object") return { found: false };
    if (Array.isArray(cur)) {
      if (typeof segment !== "number" || segment < 0 || segment >= cur.length)
        return { found: false };
      cur = cur[segment];
    } else {
      const key = String(segment);
      if (!Object.hasOwn(cur, key)) {
        // Missing leaf property on an existing parent object means the field was omitted;
        // a missing non-leaf key means `input` does not hold this sub-path at all.
        return i === path.length - 1 ? { found: true, value: undefined } : { found: false };
      }
      cur = (cur as Record<string, unknown>)[key];
    }
  }
  return { found: true, value: cur };
}

function typeWord(expected: string | undefined): string {
  switch (expected) {
    case "string":
      return "text";
    case "number":
      return "a number";
    case "int":
      return "a whole number";
    case "boolean":
      return "true or false";
    case "array":
      return "a list";
    case "object":
    case "record":
      return "an object";
    case "null":
      return "null";
    default:
      return expected ? `a ${expected}` : "a valid value";
  }
}

function actualTypeWord(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "missing";
  if (Array.isArray(value))
    return `a list of ${servedNumber(value.length)} ${plural(value.length, "item", "items")}`;
  switch (typeof value) {
    case "string":
      return value.length === 0
        ? "empty text"
        : `text (${servedNumber(value.length)} ${plural(value.length, "character", "characters")})`;
    case "number":
      return Number.isFinite(value) ? `a number (${value})` : "a non-finite number";
    case "boolean":
      return `a boolean (${value})`;
    case "object":
      return "an object";
    default:
      return typeof value;
  }
}

function formatScalar(value: unknown): string {
  if (typeof value === "string") {
    const clean = value.replace(/[\r\n\t]+/g, " ").trim();
    if (clean.length === 0) return '""';
    if (clean.startsWith("{") || clean.startsWith("[")) {
      return `text (${servedNumber(value.length)} ${plural(value.length, "character", "characters")})`;
    }
    const clipped = clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
    return `"${clipped}"`;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return actualTypeWord(value);
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  return (
    (trimmed.startsWith("[{") && trimmed.endsWith("}]")) ||
    (trimmed.startsWith('{"code":') && trimmed.endsWith("}"))
  );
}

/**
 * Returns the explicit message a schema attached to an issue, or undefined
 * when the message is zod's own English default.
 */
function customMessageOf(issue: RawIssue, found: boolean, value: unknown): string | undefined {
  const msg = (issue.message ?? "").trim();
  if (!msg || looksLikeJson(msg)) return undefined;
  const probe = found ? { ...issue, input: value } : issue;
  const fallback = zodDefaultMessage(probe as never);
  const defaultText = typeof fallback === "string" ? fallback : fallback?.message;
  if (defaultText !== undefined && msg === defaultText) return undefined;
  // When `input` was not supplied (e.g. boundTool fallback), `invalid_type`
  // default messages still start with `Invalid input: expected <expected>, received `.
  if (
    !found &&
    issue.code === "invalid_type" &&
    issue.expected &&
    msg.startsWith(`Invalid input: expected ${issue.expected}, received `)
  ) {
    return undefined;
  }
  return msg;
}

function stripRegexSlashes(pattern: string): string {
  if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
    return pattern.slice(1, pattern.lastIndexOf("/"));
  }
  return pattern;
}

function patternInWords(issue: RawIssue, found: boolean, value: unknown): string {
  const custom = customMessageOf(issue, found, value);
  if (custom) return custom.replace(/\.+$/, "");
  if (issue.pattern) {
    const source = stripRegexSlashes(issue.pattern);
    for (const known of KNOWN_PATTERNS) {
      if (known.test(source)) return known.words;
    }
    return `a string matching ${source}`;
  }
  if (issue.format && issue.format !== "regex") {
    switch (issue.format) {
      case "email":
        return 'an email address, such as "name@example.com"';
      case "url":
        return 'a URL, such as "https://example.com"';
      case "uuid":
        return 'a UUID, such as "550e8400-e29b-41d4-a716-446655440000"';
      case "datetime":
        return 'an ISO timestamp, such as "2026-12-05T10:00:00Z"';
      case "date":
        return 'an ISO date, such as "2026-12-05"';
      default:
        return `a valid ${issue.format}`;
    }
  }
  return "a valid format";
}

function endSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function pathKey(path: readonly PropertyKey[]): string {
  return path.map((p) => (typeof p === "number" ? `#${p}` : `.${String(p)}`)).join("");
}

function isMissingField(issue: RawIssue, found: boolean, value: unknown): boolean {
  if (issue.code !== "invalid_type") return false;
  if (found) return value === undefined;
  return /received undefined\b/.test(issue.message ?? "");
}

function faultSignature(issue: RawIssue, missing: boolean): string {
  switch (issue.code) {
    case "too_big":
      return `too_big:${issue.origin ?? ""}:${String(issue.maximum ?? "")}:${Boolean(issue.inclusive)}`;
    case "too_small":
      return `too_small:${issue.origin ?? ""}:${String(issue.minimum ?? "")}:${Boolean(issue.inclusive)}`;
    case "invalid_type":
      return `invalid_type:${issue.expected ?? ""}:${missing ? "missing" : "wrong"}`;
    case "invalid_value":
      return `invalid_value:${(issue.values ?? []).map(String).join("|")}`;
    case "invalid_format":
      return `invalid_format:${issue.format ?? ""}:${issue.pattern ?? ""}:${issue.message ?? ""}`;
    case "unrecognized_keys":
      return `unrecognized_keys:${(issue.keys ?? []).join(",")}`;
    case "custom":
      return `custom:${issue.message ?? ""}`;
    default:
      return `${issue.code}:${issue.message ?? ""}`;
  }
}

function renamePath(
  path: readonly PropertyKey[],
  rename?: Readonly<Record<string, string>>,
): readonly PropertyKey[] {
  if (!rename) return path;
  return path.map((segment) =>
    typeof segment === "string" && Object.hasOwn(rename, segment)
      ? (rename[segment] ?? segment)
      : segment,
  );
}

/**
 * Expand `invalid_union` issues into the closest branch's issues, or combine
 * discriminant literal mismatches (including `z.discriminatedUnion`'s
 * `options` array) into one `invalid_value` issue.
 */
function expandIssues(
  issues: readonly RawIssue[],
  inputPrefix: readonly PropertyKey[],
  fullPrefix: readonly PropertyKey[],
  input: unknown,
  hasInput: boolean,
  rename?: Readonly<Record<string, string>>,
): FlatIssue[] {
  const push = (
    issue: RawIssue,
    inputPath: readonly PropertyKey[],
    fullPath: readonly PropertyKey[],
  ) => {
    const looked = lookupInput(input, hasInput, inputPath);
    const value = looked.found ? looked.value : undefined;
    const missing = isMissingField(issue, looked.found, value);
    return {
      issue,
      fullPath: renamePath(fullPath, rename),
      found: looked.found,
      value,
      missing,
      sig: faultSignature(issue, missing),
    };
  };

  const out: FlatIssue[] = [];
  for (const issue of issues) {
    const localPath = issue.path ?? [];
    const inputPath = [...inputPrefix, ...localPath];
    const fullPath = [...fullPrefix, ...localPath];
    if (issue.code === "invalid_union") {
      // `z.discriminatedUnion` with an unknown or missing discriminator emits
      // `errors: []` and lists valid discriminators in `options`.
      if (Array.isArray(issue.options) && issue.options.length > 0) {
        const synthetic: RawIssue = {
          code: "invalid_value",
          values: issue.options,
          path: localPath,
          message: "",
        } as RawIssue;
        out.push(push(synthetic, inputPath, fullPath));
        continue;
      }
      const nonEmpty = (issue.errors ?? []).filter((branch) => branch.length > 0);
      if (nonEmpty.length === 0) {
        out.push(push(issue, inputPath, fullPath));
        continue;
      }
      const firstLiteralPath = nonEmpty[0]?.find(
        (item) =>
          item.code === "invalid_value" && Array.isArray(item.values) && item.values.length > 0,
      )?.path;
      if (firstLiteralPath) {
        const targetKey = pathKey(firstLiteralPath);
        const allMatch = nonEmpty.every((branch) =>
          branch.some(
            (item) =>
              item.code === "invalid_value" &&
              Array.isArray(item.values) &&
              item.values.length > 0 &&
              pathKey(item.path ?? []) === targetKey,
          ),
        );
        if (allMatch) {
          const combined = new Set<unknown>();
          for (const branch of nonEmpty) {
            for (const item of branch) {
              if (
                item.code === "invalid_value" &&
                Array.isArray(item.values) &&
                pathKey(item.path ?? []) === targetKey
              ) {
                for (const v of item.values) combined.add(v);
              }
            }
          }
          const synthetic: RawIssue = {
            code: "invalid_value",
            values: [...combined],
            path: firstLiteralPath,
            message: "",
          } as RawIssue;
          out.push(
            push(
              synthetic,
              [...inputPath, ...firstLiteralPath],
              [...fullPath, ...firstLiteralPath],
            ),
          );
          continue;
        }
      }
      const best = nonEmpty.reduce((winner, candidate) => {
        const wDisc = winner.filter(
          (i) => i.code === "invalid_value" && i.values?.length === 1,
        ).length;
        const cDisc = candidate.filter(
          (i) => i.code === "invalid_value" && i.values?.length === 1,
        ).length;
        if (cDisc !== wDisc) return cDisc < wDisc ? candidate : winner;
        return candidate.length < winner.length ? candidate : winner;
      });
      out.push(...expandIssues(best, inputPath, fullPath, input, hasInput, rename));
      continue;
    }
    out.push(push(issue, inputPath, fullPath));
  }
  return out;
}

function formatEnumPass(values: readonly unknown[]): string {
  if (values.length === 1) return `only ${formatScalar(values[0])} passes`;
  if (values.length <= MAX_ENUM_LISTED) {
    return `use one of: ${values.map(formatScalar).join(", ")}`;
  }
  const head = values.slice(0, ENUM_HEAD).map(formatScalar).join(", ");
  return `use one of ${servedNumber(values.length)} values, starting with ${head}`;
}

function boundWord(issue: RawIssue, kind: "big" | "small"): string {
  const n = kind === "big" ? issue.maximum : issue.minimum;
  const bound = n !== undefined ? servedNumber(n) : "the limit";
  const inclusive = issue.inclusive !== false;
  const origin = issue.origin;
  if (origin === "string" || origin === "array") {
    const [one, many] = origin === "string" ? ["character", "characters"] : ["item", "items"];
    const unit = n !== undefined ? plural(n, one, many) : many;
    // `.length(n)` reports too_big or too_small by the side the value missed on;
    // either way only n passes.
    const cmp = issue.exact
      ? "exactly"
      : kind === "big"
        ? inclusive
          ? "at most"
          : "fewer than"
        : inclusive
          ? "at least"
          : "more than";
    return `${cmp} ${bound} ${unit}`;
  }
  const cmp =
    kind === "big" ? (inclusive ? "at most" : "less than") : inclusive ? "at least" : "more than";
  return `${cmp} ${bound}`;
}

function measureOf(
  origin: string | undefined,
  found: boolean,
  value: unknown,
  compact = false,
): string | undefined {
  if (!found) return undefined;
  if (origin === "string" && typeof value === "string") {
    if (value.length === 0) return compact ? "empty" : "is empty";
    return compact
      ? `${servedNumber(value.length)} chars`
      : `is ${servedNumber(value.length)} ${plural(value.length, "character", "characters")}`;
  }
  if (origin === "array" && Array.isArray(value)) {
    const count = `${servedNumber(value.length)} ${plural(value.length, "item", "items")}`;
    return compact ? count : `has ${count}`;
  }
  if ((origin === "number" || origin === "int") && typeof value === "number") {
    return compact ? servedNumber(value) : `is ${servedNumber(value)}`;
  }
  return undefined;
}

const LENGTH_TYPES: ReadonlySet<string> = new Set(["array", "string"]);

/**
 * zod 4 runs a schema's length checks on any value with a `.length`, even one
 * that already failed the type: text sent for `z.array(...).length(1)` also
 * reports too_big with origin "string", which reads as "at most 1 character
 * passes". Such a size issue measured the wrong value in the wrong unit, so it
 * loses its own sentence and its bound joins the type fault's, in the expected
 * type's unit. A size issue carrying the schema's own message keeps its sentence.
 */
function foldTypeBounds(entries: readonly FlatIssue[]): FlatIssue[] {
  const typeAt = new Map<string, number>();
  entries.forEach((entry, index) => {
    const { issue } = entry;
    if (issue.code !== "invalid_type" || entry.missing) return;
    if (issue.expected && LENGTH_TYPES.has(issue.expected)) {
      typeAt.set(pathKey(entry.fullPath), index);
    }
  });
  if (typeAt.size === 0) return [...entries];
  const bounds = new Map<number, TypeBound[]>();
  const folded = new Set<number>();
  entries.forEach((entry, index) => {
    const { issue } = entry;
    if (issue.code !== "too_big" && issue.code !== "too_small") return;
    const at = typeAt.get(pathKey(entry.fullPath));
    const expected = at === undefined ? undefined : entries[at]?.issue.expected;
    if (at === undefined || !expected || issue.origin === expected) return;
    if (customMessageOf(issue, entry.found, entry.value)) return;
    const kind = issue.code === "too_big" ? "big" : "small";
    const own = bounds.get(at) ?? [];
    own.push({ kind, words: boundWord({ ...issue, origin: expected }, kind) });
    bounds.set(at, own);
    folded.add(index);
  });
  return entries.flatMap((entry, index) => {
    if (folded.has(index)) return [];
    const typeBounds = bounds.get(index);
    return typeBounds ? [{ ...entry, typeBounds }] : [entry];
  });
}

/** What passes a type fault: the expected type, with its own bounds lowest first. */
function typePass(expected: string | undefined, bounds: readonly TypeBound[]): string {
  const type = typeWord(expected);
  const words = new Set(
    [...bounds.filter((b) => b.kind === "small"), ...bounds.filter((b) => b.kind === "big")].map(
      (b) => b.words,
    ),
  );
  return words.size === 0 ? type : `${type} of ${joinList([...words])}`;
}

function formatSingle(entry: FlatIssue, root: string): string {
  const { issue, fullPath, found, value, missing } = entry;
  const where = formatZodPath(fullPath, root);

  if (issue.code !== "custom" && issue.code !== "invalid_format") {
    const custom = customMessageOf(issue, found, value);
    if (custom) {
      if (fullPath.length === 0 || custom.startsWith(where) || custom.startsWith(`"${where}"`)) {
        return endSentence(custom);
      }
      return endSentence(`${where}: ${custom}`);
    }
  }

  switch (issue.code) {
    case "too_big": {
      const limit = boundWord(issue, "big");
      const came = measureOf(issue.origin, found, value);
      return endSentence(
        came ? `${where} ${came}, and ${limit} pass` : `${where} is too large; ${limit} pass`,
      );
    }
    case "too_small": {
      const limit = boundWord(issue, "small");
      if (
        issue.origin === "string" &&
        issue.minimum === 1 &&
        issue.inclusive !== false &&
        found &&
        typeof value === "string"
      ) {
        if (value.length === 0)
          return endSentence(`${where} is empty, and it needs non-empty text`);
        if (value.trim().length === 0)
          return endSentence(`${where} is blank, and it needs non-empty text`);
      }
      const came = measureOf(issue.origin, found, value);
      return endSentence(
        came ? `${where} ${came}, and ${limit} pass` : `${where} is too small; ${limit} pass`,
      );
    }
    case "invalid_type": {
      if (missing) return endSentence(`${where} is required (${typeWord(issue.expected)})`);
      if (issue.expected === "int" && found && typeof value === "number") {
        return endSentence(`${where} is ${value}, and a whole number passes`);
      }
      const pass = typePass(issue.expected, entry.typeBounds ?? []);
      if (found) return endSentence(`${where} is ${actualTypeWord(value)}, and ${pass} passes`);
      return endSentence(`${where} must be ${pass}`);
    }
    case "invalid_value": {
      const values = issue.values ?? [];
      const pass = values.length > 0 ? formatEnumPass(values) : "provide a valid value";
      if (found && value !== undefined)
        return endSentence(`${where} is ${formatScalar(value)}; ${pass}`);
      if (found && value === undefined) return endSentence(`${where} is required; ${pass}`);
      return endSentence(`${where} is not valid; ${pass}`);
    }
    case "invalid_format": {
      const expected = patternInWords(issue, found, value);
      if (found && value !== undefined) {
        return endSentence(`${where} is ${formatScalar(value)}, and it must be ${expected}`);
      }
      return endSentence(`${where} must be ${expected}`);
    }
    case "unrecognized_keys": {
      const keys = issue.keys ?? [];
      const label = fullPath.length === 0 && root === "the input" ? "The input" : where;
      const word = keys.length === 1 ? "unrecognized field" : "unrecognized fields";
      return endSentence(
        `${label} has ${word} ${keys.join(", ")}; remove ${keys.length === 1 ? "it" : "them"}`,
      );
    }
    case "custom": {
      const raw = (issue.message ?? "").trim();
      const msg = !raw || looksLikeJson(raw) ? "failed validation" : raw;
      if (fullPath.length === 0 || msg.startsWith(where)) return endSentence(msg);
      return endSentence(`${where}: ${msg}`);
    }
    default: {
      const raw = (issue.message ?? "").replace(/^Invalid input:\s*/i, "").trim();
      const msg = !raw || looksLikeJson(raw) ? "is not valid" : raw;
      return endSentence(`${where}: ${msg}`);
    }
  }
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function formatFoldedGroup(group: readonly FlatIssue[], root: string): string {
  const first = group[0];
  if (!first) return "";
  if (group.length === 1) return formatSingle(first, root);
  const { issue, missing } = first;
  const tpl = formatZodPath(first.fullPath, root, true);

  const subject =
    group.length <= 3
      ? joinList(
          group.map((entry) => {
            const p = formatZodPath(entry.fullPath, root);
            const m =
              issue.code === "too_big" || issue.code === "too_small"
                ? measureOf(issue.origin, entry.found, entry.value, true)
                : undefined;
            return m ? `${p} (${m})` : p;
          }),
        )
      : `${servedNumber(group.length)} items at ${tpl} (${group
          .slice(0, 2)
          .map((entry) => formatZodPath(entry.fullPath, root))
          .join(", ")} and ${servedNumber(group.length - 2)} more)`;

  switch (issue.code) {
    case "too_big":
      return endSentence(`${subject} exceed the limit; ${boundWord(issue, "big")} pass`);
    case "too_small": {
      if (issue.origin === "string" && issue.minimum === 1 && issue.inclusive !== false) {
        return endSentence(`${subject} are empty, and each needs non-empty text`);
      }
      return endSentence(`${subject} are below the limit; ${boundWord(issue, "small")} pass`);
    }
    case "invalid_type":
      return endSentence(
        missing
          ? `${subject} are required (${typeWord(issue.expected)})`
          : `${subject} have the wrong type; ${typePass(
              issue.expected,
              group.flatMap((entry) => entry.typeBounds ?? []),
            )} passes`,
      );
    case "invalid_value": {
      const values = issue.values ?? [];
      const pass = values.length > 0 ? formatEnumPass(values) : "provide a valid value";
      return endSentence(`${subject} are not valid; ${pass}`);
    }
    case "invalid_format":
      return endSentence(
        `${subject} do not match the expected format; each must be ${patternInWords(issue, first.found, first.value)}`,
      );
    case "unrecognized_keys": {
      const keys = issue.keys ?? [];
      const word = keys.length === 1 ? "unrecognized field" : "unrecognized fields";
      return endSentence(
        `${subject} have ${word} ${keys.join(", ")}; remove ${keys.length === 1 ? "it" : "them"}`,
      );
    }
    case "custom": {
      const raw = (issue.message ?? "").trim();
      const msg = !raw || looksLikeJson(raw) ? "failed validation" : raw;
      return endSentence(`${subject}: ${msg}`);
    }
    default: {
      const raw = (issue.message ?? "").replace(/^Invalid input:\s*/i, "").trim();
      const msg = !raw || looksLikeJson(raw) ? "are not valid" : raw;
      return endSentence(`${subject}: ${msg}`);
    }
  }
}

/**
 * Translate a `z.ZodError` or list of zod issues into plain sentences naming
 * each fault's parameter path, what came, and what passes.
 */
export function zodRefusal(
  error: z.ZodError | readonly z.core.$ZodIssue[],
  options: ZodRefusalOptions = {},
): string {
  const issues: readonly RawIssue[] =
    error instanceof z.ZodError
      ? (error.issues as readonly RawIssue[])
      : (error as readonly RawIssue[]);
  const root = options.root ?? "the input";
  if (issues.length === 0) {
    const label = root === "the input" ? "The input" : root;
    return endSentence(`${label} did not pass validation`);
  }

  const hasInput = Object.hasOwn(options, "input");
  const fullPrefix: readonly PropertyKey[] =
    options.prefix === undefined
      ? []
      : typeof options.prefix === "string"
        ? [options.prefix]
        : options.prefix;

  const flat = expandIssues(issues, [], fullPrefix, options.input, hasInput, options.rename);
  const seen = new Set<string>();
  const unique: FlatIssue[] = [];
  for (const entry of flat) {
    const dedupeKey = `${pathKey(entry.fullPath)}::${entry.sig}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    unique.push(entry);
  }

  // Group repeated faults on sibling array items (paths containing a numeric index).
  const groups: FlatIssue[][] = [];
  const groupIndex = new Map<string, number>();
  for (const entry of foldTypeBounds(unique)) {
    const hasIndex = entry.fullPath.some((segment) => typeof segment === "number");
    if (!hasIndex) {
      groups.push([entry]);
      continue;
    }
    const key = `${formatZodPath(entry.fullPath, root, true)}::${entry.sig}`;
    const existing = groupIndex.get(key);
    const bucket = existing !== undefined ? groups[existing] : undefined;
    if (bucket) {
      bucket.push(entry);
    } else {
      groupIndex.set(key, groups.length);
      groups.push([entry]);
    }
  }

  return groups
    .map((group) => formatFoldedGroup(group, root))
    .filter(Boolean)
    .join(" ");
}

/**
 * Parse `input` with `schema`, throwing a plain-English refusal from
 * `zodRefusal` instead of a raw `ZodError` when validation fails.
 */
export function parseWithZodRefusal<T>(
  schema: z.ZodType<T>,
  input: unknown,
  options?: Omit<ZodRefusalOptions, "input"> & { lead?: string },
): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const text = zodRefusal(parsed.error, { ...options, input });
  throw new Error(options?.lead ? `${options.lead}: ${text}` : text);
}
