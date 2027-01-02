/**
 * New logic that phone, desktop and command line share belongs in the shared Rust core. This test keeps
 * the TypeScript logic from growing unnoticed. A logic file is every TypeScript file under `src/` that is
 * not a test, a type declaration, a component (`.tsx`) or a screen named in the list.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import list from "./typescript-logic-ceilings.json";

// The size of `ceilings` when the list was made. Never raise these: growth goes into `exceptions`.
const START_FILES = 157;
const START_LINES = 26016;

interface Exception {
  lines: number;
  order: string;
  reason: string;
}
const screens: string[] = list.screens;
const ceilings: Record<string, number> = list.ceilings;
const exceptions: Record<string, Exception> = list.exceptions;

const src = fileURLToPath(new URL("..", import.meta.url));
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .map((found) => relative(src, join(src, found)).split(sep).join("/"))
  .filter(
    (path) =>
      /\.(ts|mts|cts)$/.test(path) &&
      !/(^|\/)__tests__\/|\.test\.|\.d\.[mc]?ts$/.test(path),
  );

const lineCount = (path: string) =>
  readFileSync(join(src, path), "utf8").split("\n").length - 1;

const WHAT_TO_DO =
  "Write this logic in the shared Rust core, or name the file in `exceptions` of " +
  "src/__tests__/typescript-logic-ceilings.json with its line count, the order and the reason " +
  "(a file that only draws a screen goes into `screens`).";

describe("TypeScript logic under src/", () => {
  it("has no new logic file and no file above its ceiling", () => {
    const over = sources
      .filter((path) => !screens.includes(path))
      .map((path) => ({
        path,
        lines: lineCount(path),
        ceiling: Math.max(ceilings[path] ?? 0, exceptions[path]?.lines ?? 0),
      }))
      .filter(
        (file) =>
          file.lines > file.ceiling ||
          !(file.path in ceilings || file.path in exceptions),
      )
      .map(
        (file) => `${file.path}: ${file.lines} lines, ceiling ${file.ceiling}`,
      );
    expect(over, WHAT_TO_DO).toEqual([]);
  });

  it("lists only files that exist", () => {
    const named = [
      ...screens,
      ...Object.keys(ceilings),
      ...Object.keys(exceptions),
    ];
    expect(
      named.filter((path) => !sources.includes(path)),
      "Remove these names from the list.",
    ).toEqual([]);
  });

  it("keeps the starting ceilings and names an order and a reason for every exception", () => {
    const starting = Object.values(ceilings);
    expect(starting.length, WHAT_TO_DO).toBeLessThanOrEqual(START_FILES);
    expect(
      starting.reduce((sum, lines) => sum + lines, 0),
      WHAT_TO_DO,
    ).toBeLessThanOrEqual(START_LINES);
    const unnamed = Object.entries(exceptions)
      .filter(
        ([, entry]) =>
          !/^ORD-[A-Z]+-\d+$/.test(entry.order) || !entry.reason?.trim(),
      )
      .map(([path]) => path);
    expect(
      unnamed,
      "Give each exception its order (ORD-...) and a reason.",
    ).toEqual([]);
  });
});
