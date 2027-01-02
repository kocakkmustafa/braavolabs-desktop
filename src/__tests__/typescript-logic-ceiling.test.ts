/**
 * New logic that phone, desktop and command line share belongs in the shared Rust core. This test keeps
 * the TypeScript logic from growing unnoticed. A logic file is every TypeScript (or JavaScript) file under `src/` that is
 * not a test, a type declaration, a component (`.tsx`, `.jsx`) or a screen named in the list.
 *
 * `screens` and `ceilings` in the list are the state at the start and are pinned by a digest: they are
 * never edited, also not when a file shrinks or goes away. Everything later goes into `exceptions`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import list from "./typescript-logic-ceilings.json";

const START_DIGEST =
  "d97bc080b7d1950b856b467df0b03882d0df8a657f9ec36d11235d38bf7842b6";

interface Exception {
  lines: number;
  order: string;
  reason: string;
}
interface List {
  screens: string[];
  ceilings: Record<string, number>;
  exceptions: Record<string, Exception>;
}
type Sources = Record<string, number>;

const digest = ({ screens, ceilings }: List) =>
  createHash("sha256")
    .update(JSON.stringify({ screens, ceilings }))
    .digest("hex");

const named = (entry: Exception) =>
  /^ORD-[A-Z]+-\d+$/.test(entry.order) && !!entry.reason?.trim();

/** What is wrong with `sources` (path to line count) under `rules`; empty when nothing is. */
function problems(sources: Sources, rules: List, start: string): string[] {
  const found: string[] = [];
  if (digest(rules) !== start) found.push("`screens` or `ceilings` was edited");
  for (const [path, entry] of Object.entries(rules.exceptions)) {
    if (!named(entry))
      found.push(`${path}: exception without an order (ORD-...) and a reason`);
    if (!(path in sources))
      found.push(`${path}: exception for a file that does not exist`);
  }
  for (const [path, lines] of Object.entries(sources)) {
    const exception = rules.exceptions[path];
    if (!exception && rules.screens.includes(path)) continue;
    const ceiling = exception?.lines ?? rules.ceilings[path];
    if (ceiling === undefined || lines > ceiling)
      found.push(`${path}: ${lines} lines, ceiling ${ceiling ?? 0}`);
  }
  return found;
}

/** Lines as the ceilings count them: any line end, also a last line without one; 200 characters are one line. */
function size(text: string): number {
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/);
  if (lines.at(-1) === "") lines.pop();
  return lines.reduce(
    (sum, line) => sum + Math.max(1, Math.ceil(line.length / 200)),
    0,
  );
}

const WHAT_TO_DO =
  "Write this logic in the shared Rust core, or leave `screens` and `ceilings` as they are and name the " +
  "file in `exceptions` of src/__tests__/typescript-logic-ceilings.json with its line count, the order " +
  "and the reason.";

const src = fileURLToPath(new URL("..", import.meta.url));
const sources: Sources = Object.fromEntries(
  readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((found) => relative(src, join(src, found)).split(sep).join("/"))
    .filter(
      (path) =>
        /\.(ts|mts|cts|js|mjs|cjs)$/.test(path) &&
        !/(^|\/)__tests__\/|\.test\.|\.d\.[mc]?ts$/.test(path),
    )
    .map((path) => [path, size(readFileSync(join(src, path), "utf8"))]),
);

describe("TypeScript logic under src/", () => {
  it("has no new logic file and no growth without a written exception", () => {
    expect(problems(sources, list, START_DIGEST), WHAT_TO_DO).toEqual([]);
  });

  const start: List = {
    screens: ["a-view.ts"],
    ceilings: { "old.ts": 5, "gone.ts": 9 },
    exceptions: {},
  };
  const tree: Sources = { "a-view.ts": 50, "old.ts": 5 };
  const check = (more: Sources, edit: Partial<List> = {}) =>
    problems({ ...tree, ...more }, { ...start, ...edit }, digest(start));
  const why: Exception = { lines: 1, order: "ORD-X-1", reason: "why" };

  it("lets a file shrink or go away without touching the list", () => {
    expect(check({ "old.ts": 2 })).toEqual([]);
  });

  it("does not let a new file in as a screen", () => {
    expect(
      check({ "new.ts": 1 }, { screens: ["a-view.ts", "new.ts"] }),
    ).not.toEqual([]);
  });

  it("does not let a new file take the place of a removed one, or an old ceiling rise", () => {
    expect(
      check({ "new.ts": 1 }, { ceilings: { "old.ts": 5, "new.ts": 1 } }),
    ).not.toEqual([]);
    expect(
      check({ "old.ts": 6 }, { ceilings: { "old.ts": 6, "gone.ts": 8 } }),
    ).not.toEqual([]);
  });

  it("lets a new or grown file in only with an order and a reason", () => {
    expect(check({ "new.ts": 1 }, { exceptions: { "new.ts": why } })).toEqual(
      [],
    );
    expect(
      check(
        { "old.ts": 6 },
        { exceptions: { "old.ts": { ...why, lines: 6 } } },
      ),
    ).toEqual([]);
    expect(
      check(
        { "new.ts": 1 },
        { exceptions: { "new.ts": { ...why, order: "" } } },
      ),
    ).not.toEqual([]);
    expect(
      check(
        { "new.ts": 1 },
        { exceptions: { "new.ts": { ...why, reason: " " } } },
      ),
    ).not.toEqual([]);
    expect(
      check({ "new.ts": 2 }, { exceptions: { "new.ts": why } }),
    ).not.toEqual([]);
  });

  it("counts a last line without a newline, every kind of line end and a very long line", () => {
    expect(size("")).toBe(0);
    expect(size("a\nb\n")).toBe(2);
    expect(size("a\nb")).toBe(2);
    expect(size("a\r\nb\r\n")).toBe(2);
    expect(size("a\rb\u2028c\u2029d")).toBe(4);
    expect(size("x".repeat(200))).toBe(1);
    expect(size("x".repeat(401))).toBe(3);
  });
});
