#!/usr/bin/env node
// BRA-549: `cargo test` exits 0 even when a filter or a cfg change leaves almost no test running. This reads the saved
// `cargo test` output and fails when the summed `passed` count is below the floor, when any test failed, or when the log is
// missing, empty or has no `test result:` line (fail-closed; exit 1).
// Usage: node scripts/require-rust-test-count.mjs <cargo-test.log> [min-passed]   (default floor: RUST_TEST_MIN or DEFAULT_MIN:
// the lowest floor in .github/workflows/ci.yml, where each system has its own; that file says how they are raised)
import { readFileSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MIN = 826;

export function evaluate(log, min = DEFAULT_MIN) {
  const rows = [...String(log).matchAll(/^test result: (\w+)\. (\d+) passed; (\d+) failed;/gm)];
  let passed = 0;
  let failed = 0;
  let notOk = 0;
  for (const m of rows) {
    if (m[1] !== "ok") notOk += 1;
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  const problems = [];
  if (rows.length === 0) problems.push("no `test result:` line in the cargo test output");
  if (failed > 0 || notOk > 0) problems.push(`${failed} Rust test(s) failed`);
  if (passed < min) problems.push(`${passed} Rust tests passed, below the floor of ${min}`);
  return { results: rows.length, passed, failed, problems };
}

// Entry guard. Decision rule (fail closed): no argv[1] means we were imported. Otherwise resolve BOTH sides with
// realpath and compare; if either realpath fails, the comparison is undecidable, so we run the gate when argv[1]
// names this very file (same basename) instead of silently exiting 0, and treat anything else as an import.
export function isMainModule(argv1, selfUrl, real = realpathSync) {
  if (!argv1) return false;
  const self = fileURLToPath(selfUrl);
  try {
    return real(resolve(argv1)) === real(self);
  } catch {
    return resolve(argv1) === self || basename(argv1) === basename(self);
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: require-rust-test-count.mjs <cargo-test.log> [min-passed]");
    process.exit(2);
  }
  const min = Number(process.argv[3] ?? process.env.RUST_TEST_MIN ?? DEFAULT_MIN);
  if (!Number.isInteger(min) || min < 1) {
    console.error(`::error::invalid floor: ${process.argv[3] ?? process.env.RUST_TEST_MIN}`);
    process.exit(1);
  }
  let log;
  try {
    log = readFileSync(path, "utf8");
  } catch (e) {
    console.error(`::error::cannot read the cargo test output at ${path}: ${e.message}`);
    process.exit(1);
  }
  const r = evaluate(log, min);
  console.log(`Rust tests: results=${r.results} passed=${r.passed} failed=${r.failed} floor=${min}`);
  if (r.problems.length) {
    for (const p of r.problems) console.error(`::error::${p}`);
    process.exit(1);
  }
}
