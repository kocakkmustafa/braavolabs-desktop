import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DEFAULT_MIN, evaluate, isMainModule } from "./require-rust-test-count.mjs";

const ok = (n) => `test result: ok. ${n} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.1s\n`;
const script = fileURLToPath(new URL("./require-rust-test-count.mjs", import.meta.url));

function run(content, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "rtc-"));
  const file = join(dir, "cargo.log");
  if (content !== null) writeFileSync(file, content);
  return spawnSync(process.execPath, [script, file, ...args], { encoding: "utf8" });
}

test("sums passed across binaries and passes at or above the floor", () => {
  assert.equal(evaluate(ok(150) + ok(60), 200).problems.length, 0);
  assert.equal(evaluate(ok(200), 200).passed, 200);
});

test("below the floor is a problem", () => {
  assert.match(evaluate(ok(3), 200).problems.join(), /below the floor/);
});

test("a failed test is a problem even above the floor", () => {
  const log = ok(300) + "test result: FAILED. 5 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n";
  assert.match(evaluate(log, 200).problems.join(), /failed/);
});

test("empty and garbage input fail closed", () => {
  assert.notEqual(evaluate("", 200).problems.length, 0);
  assert.notEqual(evaluate("running 0 tests\n", 200).problems.length, 0);
});

test("CLI: exit codes", () => {
  assert.equal(run(ok(250), "200").status, 0);
  assert.equal(run(ok(5), "200").status, 1);
  assert.equal(run("", "200").status, 1);
  assert.equal(run("not a log").status, 1);
  assert.equal(run(null).status, 1);
  assert.equal(run(ok(250), "abc").status, 1);
});

test("every call in CI names its own floor; one test below fails, the floor itself passes", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const calls = ci.match(/run: node scripts\/require-rust-test-count\.mjs .*/g);
  const floors = calls.map((call) => Number(/cargo-test\.log" (\d+)$/.exec(call)?.[1]));
  assert.equal(floors.length, 3);
  assert.equal(Math.min(...floors), DEFAULT_MIN);
  for (const floor of floors) {
    assert.equal(run(ok(floor - 1), String(floor)).status, 1);
    assert.equal(run(ok(floor), String(floor)).status, 0);
  }
  assert.equal(run(ok(DEFAULT_MIN - 1)).status, 1);
  assert.equal(run(ok(DEFAULT_MIN)).status, 0);
});

// BRA-551: entry guard fail-closed behaviour.
test("invoked through a symlink to the script still enforces the floor", () => {
  const dir = mkdtempSync(join(tmpdir(), "rtc-link-"));
  const link = join(dir, "rtc-link.mjs");
  symlinkSync(script, link);
  const log = join(dir, "cargo.log");
  writeFileSync(log, ok(3));
  const r = spawnSync(process.execPath, [link, log, "200"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /below the floor/);
});

test("invoked through a symlinked directory still enforces the floor", () => {
  const dir = mkdtempSync(join(tmpdir(), "rtc-dirlink-"));
  symlinkSync(fileURLToPath(new URL(".", import.meta.url)), join(dir, "s"));
  const log = join(dir, "cargo.log");
  writeFileSync(log, ok(3));
  const r = spawnSync(process.execPath, [join(dir, "s", "require-rust-test-count.mjs"), log, "200"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
});

test("isMainModule: no argv is import; same file is main; other file is not", () => {
  const self = import.meta.url;
  assert.equal(isMainModule(undefined, self), false);
  assert.equal(isMainModule(fileURLToPath(self), self), true);
  assert.equal(isMainModule(fileURLToPath(new URL("./other.mjs", self)), self), false);
});

test("isMainModule: realpath failure on a path naming this script runs the gate (fail closed)", () => {
  const self = new URL("./require-rust-test-count.mjs", import.meta.url).href;
  const boom = () => {
    throw new Error("EIO");
  };
  assert.equal(isMainModule(fileURLToPath(self), self, boom), true);
  assert.equal(isMainModule("/nonexistent/other.mjs", self, boom), false);
});
