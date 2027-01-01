// The Windows installer trial, tried without Windows: a pretend machine stands in for the installer, the registry
// and the app. The update server is the real one.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { nextPatch, parseRegQuery, runTrial, trialConfig, updateFeed } from "./windows-installer-trial.mjs";

const files = {
  version: "1.1.0", shipped: "shipped", older: "older", newer: "newer", genuine: "good", wrongKey: "other", changed: "changed",
};

/** A machine on which everything works, unless `faults` says otherwise. */
function pretend(faults = {}) {
  let app = null; // { version, trial }
  let leftovers = [];
  let running = false;
  let offer = null;
  let downloaded = null;
  const log = [];
  const io = {
    log: (line) => log.push(line),
    sleep: async () => {},
    entry: async () => app && { version: app.version },
    files: async () => ({
      program: app ? !faults.noProgram : !!faults.programStays,
      shortcuts: app ? (faults.noShortcut ? [] : ["Braavolabs.lnk"]) : leftovers,
    }),
    async install(file) {
      if (faults.install === file) return;
      app = { version: "1.1.0", trial: file === "older" };
    },
    async remove() {
      if (faults.uninstall) return;
      app = null;
      leftovers = faults.shortcutStays ? ["Braavolabs.lnk"] : [];
    },
    async start() {
      if (faults.noStart) throw new Error("gave up waiting for the app window");
      running = true;
      return {
        screenshot: async () => {},
        async evaluate(expression) {
          if (expression.includes("getVersion")) {
            return { version: faults.saysVersion ?? app.version, signIn: !faults.blank, updater: faults.noUpdater ? "undefined" : "function" };
          }
          if (expression.includes(".check()")) {
            if (!faults.noFetch) offer.fetched = true;
            const good = offer.signature === "good" && offer.file === "newer";
            if (faults.networkDown) return { stage: "download", error: "connection reset" };
            if (good && faults.refusesGood) return { stage: "download", error: "The signature verification failed" };
            if (!good && !faults.accepts?.includes(offer.file + "/" + offer.signature)) {
              return { stage: "download", version: offer.version, error: "The signature verification failed" };
            }
            downloaded = offer.version;
            return { stage: "downloaded", version: offer.version };
          }
          running = false;
          if (!faults.installDoesNothing) app.version = downloaded;
          running = !faults.noRestart;
          return true;
        },
      };
    },
    async running() { return running; },
    async stop() { running = false; },
    feed(next) {
      offer = { ...next };
      const mine = offer;
      return { downloads: () => (mine.fetched ? 1 : 0) };
    },
  };
  return { io, log, machine: () => ({ app, running }) };
}

test("a working installer passes every check and leaves nothing behind", async () => {
  const world = pretend();
  assert.deepEqual(await runTrial(world.io, files), []);
  assert.deepEqual(world.machine(), { app: null, running: false });
  for (const done of ["a file signed with another key: refused", "a file changed after signing: refused", "updated: Windows lists version 1.1.1", "removed:"]) {
    assert.ok(world.log.some((line) => line.startsWith("ok") && line.includes(done)), done);
  }
});

test("each fault of the installer, the app or the updater fails the trial", async () => {
  const faults = {
    "installs nothing": [{ install: "shipped" }, /Windows lists version 1\.1\.0/],
    "no program file": [{ noProgram: true }, /program file is there/],
    "no shortcut": [{ noShortcut: true }, /shortcut is there/],
    "does not start": [{ noStart: true }, /app window/],
    "blank window": [{ blank: true }, /sign-in screen/],
    "wrong version in the app": [{ saysVersion: "9.9.9" }, /says it is/],
    "no updater": [{ noUpdater: true }, /native updater/],
    "accepts another key": [{ accepts: ["newer/other"] }, /another key: refused/],
    "accepts a changed file": [{ accepts: ["changed/good"] }, /changed after signing: refused/],
    "a network error is no refusal": [{ networkDown: true }, /refused for its signature/],
    "refusal without a download": [{ noFetch: true }, /the app fetched it/],
    "refuses the genuine update": [{ refusesGood: true }, /genuine update is accepted/],
    "update installs nothing": [{ installDoesNothing: true }, /Windows to list version 1\.1\.1/],
    "no restart": [{ noRestart: true }, /started again by itself/],
    "uninstall does nothing": [{ uninstall: true }, /no longer lists/],
    "program file stays": [{ programStays: true }, /program file is gone/],
    "shortcut stays": [{ shortcutStays: true }, /no shortcut is left/],
  };
  for (const [name, [fault, expected]] of Object.entries(faults)) {
    const failures = await runTrial(pretend(fault).io, files);
    assert.ok(failures.some((f) => expected.test(f)), `${name}: ${JSON.stringify(failures)}`);
  }
});

test("a fault in the first part still lets the update be tried", async () => {
  const world = pretend({ install: "shipped" });
  await runTrial(world.io, files);
  assert.ok(world.log.some((line) => line.startsWith("ok") && line.includes("the genuine update is accepted")));
  const stopped = pretend({ blank: true }); // both parts break off after the install
  await runTrial(stopped.io, files);
  assert.deepEqual(stopped.machine(), { app: null, running: false });
});

test("the update server gives the offered file and counts who fetched it", async () => {
  const folder = mkdtempSync(join(tmpdir(), "feed-"));
  const feed = updateFeed(0);
  try {
    await new Promise((done) => feed.server.once("listening", done));
    const base = `http://127.0.0.1:${feed.server.address().port}`;
    assert.equal((await fetch(`${base}/latest.json`)).status, 404);
    writeFileSync(join(folder, "setup.exe"), "bytes");
    const offered = feed.offer({ version: "1.1.1", signature: "sig", file: join(folder, "setup.exe") });
    const manifest = await (await fetch(`${base}/latest.json`)).json();
    assert.equal(manifest.version, "1.1.1");
    const entry = manifest.platforms["windows-x86_64"];
    assert.equal(entry.signature, "sig");
    assert.equal(offered.downloads(), 0);
    assert.equal(await (await fetch(entry.url)).text(), "bytes");
    assert.equal(offered.downloads(), 1);
  } finally {
    feed.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("only the trial build looks anywhere else, and never with the release key", () => {
  const shipped = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const updater = shipped.plugins.updater;
  assert.equal(updater.dangerousInsecureTransportProtocol, undefined);
  assert.equal(updater.dangerousAcceptInvalidCerts, undefined);
  assert.ok(updater.endpoints.every((url) => url.startsWith("https://github.com/kocakkmustafa/")));
  const trial = trialConfig("1.1.0", "run-key");
  assert.equal(trial.plugins.updater.pubkey, "run-key");
  assert.equal(trial.plugins.updater.dangerousInsecureTransportProtocol, true); // the updater refuses plain http otherwise
  assert.deepEqual(trial.plugins.updater.endpoints, ["http://127.0.0.1:8765/latest.json"]);
  assert.deepEqual(Object.keys(trial), ["version", "plugins"]);
});

test("versions and registry answers are read as they are written", () => {
  assert.equal(nextPatch("1.1.9"), "1.1.10");
  assert.throws(() => nextPatch("1.1.0-rc.1"));
  const text = "\r\nHKEY_CURRENT_USER\\Software\\Uninstall\\Braavolabs\r\n    DisplayVersion    REG_SZ    1.1.0\r\n" +
    '    UninstallString    REG_SZ    "C:\\Users\\a b\\AppData\\Local\\Braavolabs\\uninstall.exe"\r\n    NoModify    REG_DWORD    0x1\r\n';
  assert.deepEqual(parseRegQuery(text), {
    DisplayVersion: "1.1.0",
    UninstallString: "C:\\Users\\a b\\AppData\\Local\\Braavolabs\\uninstall.exe",
    NoModify: "0x1",
  });
  assert.deepEqual(parseRegQuery(""), {});
});
