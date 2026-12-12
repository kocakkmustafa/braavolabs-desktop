import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { evaluate } from "./require-rust-test-count.mjs";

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
