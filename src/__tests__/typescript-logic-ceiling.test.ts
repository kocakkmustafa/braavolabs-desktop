/**
 * New logic that phone, desktop and command line share belongs in the shared Rust core. This test keeps
 * the TypeScript logic from growing unnoticed. A logic file is every TypeScript file under `src/` that is
 * not a test, a type declaration, a component (`.tsx`) or a screen named in the list.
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
  "59dfb7a327235cd7e1aa66c5c761777d2c69766f49c69208aa4624b2a61b4c77";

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
        /\.(ts|mts|cts)$/.test(path) &&
        !/(^|\/)__tests__\/|\.test\.|\.d\.[mc]?ts$/.test(path),
    )
    .map((path) => [
      path,
      readFileSync(join(src, path), "utf8").split("\n").length - 1,
    ]),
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
});
