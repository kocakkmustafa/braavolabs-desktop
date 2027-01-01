#!/usr/bin/env node
// Install, start, update and remove the Windows installer on a Windows machine with nobody at it.
//
//   node scripts/windows-installer-trial.mjs <installer-as-shipped.exe> <folder-for-pictures>
//
// 1. The installer exactly as built for a release: install, start, remove.
// 2. The update: two more installers are built for this run only (this version and the next patch version). They
//    differ from the shipped one in the version and in where they look for updates: a server inside this process,
//    with a key made for this run. The app's own native updater must refuse a file signed with another key and a
//    file changed after signing, then install the genuine one.
// Only for a throwaway machine: it installs and removes the app for the current user and ends its processes.
// No stored key, no account and no outside service is used. Tried off Windows by windows-installer-trial.test.mjs.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT = "Braavolabs";
const PROCESS = "braavolabs-desktop.exe";
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT}`;
const FEED_PORT = 8765;
const DEBUG_PORT = 9222;

export function nextPatch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`not a plain x.y.z version: ${version}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** What a trial build changes on top of tauri.conf.json. Never part of a shipped build. */
export function trialConfig(version, pubkey, port = FEED_PORT) {
  return {
    version,
    plugins: {
      updater: { pubkey, endpoints: [`http://127.0.0.1:${port}/latest.json`], dangerousInsecureTransportProtocol: true },
    },
  };
}

/** The values of one key as `reg query` prints them, quotes around a whole value removed. */
export function parseRegQuery(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s{4}(.+?)\s{4}REG_[A-Z_]+\s{4}(.*)$/.exec(line);
    if (m) values[m[1]] = m[2].trim().replace(/^"(.*)"$/, "$1");
  }
  return values;
}

// ── the trial ───────────────────────────────────────────────────────────────
// `io` is the machine (windowsMachine below, a pretend one in the test). Every check is recorded; a step that
// cannot go on ends its own part only, so one run names everything that is wrong.

async function until(io, what, probe, seconds) {
  for (let left = seconds; ; left--) {
    const value = await probe();
    if (value) return value;
    if (left <= 0) throw new Error(`gave up waiting for ${what} (${seconds} s)`);
    await io.sleep(1000);
  }
}

const PAGE_STATE = `(async () => ({
  version: await window.__TAURI__.app.getVersion(),
  signIn: !!document.querySelector('#app input[type="password"]'),
  updater: typeof window.__TAURI__.updater?.check,
}))()`;

/** Asks the app's native updater for the update and downloads it. The signature is checked by the host. */
const DOWNLOAD = `(async () => {
  let update;
  try { update = await window.__TAURI__.updater.check(); } catch (e) { return { stage: "check", error: String(e) }; }
  if (!update) return { stage: "check", error: "no update offered" };
  try { await update.download(); } catch (e) { return { stage: "download", version: update.version, error: String(e) }; }
  window.__trialUpdate = update;
  return { stage: "downloaded", version: update.version };
})()`;

// Install ends the app, so the answer to this call is given first.
const INSTALL = `setTimeout(() => window.__trialUpdate.install(), 500), true`;

export async function runTrial(io, { version, shipped, older, newer, genuine, wrongKey, changed }) {
  const failures = [];
  const expect = (ok, what) => {
    io.log(`${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) failures.push(what);
    return ok;
  };
  const part = async (name, body) => {
    io.log(`── ${name}`);
    try {
      await body();
    } catch (e) {
      expect(false, `${name}: ${e.message}`);
    } finally {
      // The next part starts on a machine without the app, whatever happened in this one.
      await io.stop();
      if (await io.entry()) await io.remove().catch((e) => expect(false, `${name}: cleanup failed: ${e.message}`));
    }
  };

  const install = async (file, wanted) => {
    await io.install(file);
    const entry = await io.entry();
    expect(entry?.version === wanted, `installed: Windows lists version ${wanted} (got ${entry?.version ?? "nothing"})`);
    if (!entry) throw new Error("not installed");
    const present = await io.files();
    expect(present.program, "installed: the program file is there");
    expect(present.shortcuts.length > 0, "installed: a Start menu shortcut is there");
  };

  const start = async (wanted, picture) => {
    const page = await io.start();
    const state = await until(io, "the sign-in screen", async () => {
      const s = await page.evaluate(PAGE_STATE).catch(() => null);
      return s?.signIn ? s : null;
    }, 60);
    expect(state.version === wanted, `started: the app says it is ${wanted} (got ${state.version})`);
    expect(state.updater === "function", "started: the native updater can be asked");
    await page.screenshot(picture);
    return page;
  };

  const remove = async () => {
    await io.stop();
    await io.remove();
    expect(!(await io.entry()), "removed: Windows no longer lists the app");
    const left = await io.files();
    expect(!left.program, "removed: the program file is gone");
    expect(left.shortcuts.length === 0, `removed: no shortcut is left (${left.shortcuts.join(", ") || "none"})`);
  };

  await part("the installer as shipped", async () => {
    await install(shipped, version);
    await start(version, "1-shipped-started.png");
    await remove();
  });

  const next = nextPatch(version);
  await part("the update", async () => {
    await install(older, version);
    const page = await start(version, "2-before-update.png");
    for (const [what, signature, file] of [
      ["a file signed with another key", wrongKey, newer],
      ["a file changed after signing", genuine, changed],
    ]) {
      const before = io.feed({ version: next, signature, file });
      const got = await page.evaluate(DOWNLOAD);
      expect(before.downloads() > 0, `${what}: the app fetched it`);
      // The words are the ones src/updater.ts reads to say "signature" instead of "download failed".
      expect(got.stage === "download" && /signature|minisign/i.test(got.error),
        `${what}: refused for its signature (${got.stage}: ${got.error ?? "accepted"})`);
      expect((await io.entry())?.version === version, `${what}: version ${version} is still installed`);
    }

    io.feed({ version: next, signature: genuine, file: newer });
    const got = await page.evaluate(DOWNLOAD);
    if (!expect(got.stage === "downloaded" && got.version === next,
      `the genuine update is accepted (${got.stage}: ${got.error ?? got.version})`)) return;
    await page.evaluate(INSTALL);
    await until(io, `Windows to list version ${next}`, async () => (await io.entry())?.version === next, 180);
    expect(true, `updated: Windows lists version ${next}`);
    const restarted = await until(io, "the app to start again by itself", () => io.running(), 60).catch(() => false);
    expect(!!restarted, "updated: the app started again by itself");
    await io.stop();
    await start(next, "3-after-update.png");
    await remove();
  });

  return failures;
}

// ── the machine ─────────────────────────────────────────────────────────────

/** One page of a Chromium-based view (WebView2), driven over its debugging port. */
export async function connectPage(port, { timeoutMs = 120_000 } = {}) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  const target = targets.find((t) => t.type === "page" && !t.url.startsWith("devtools:"));
  if (!target) throw new Error("no page yet");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.onopen = done;
    socket.onerror = () => fail(new Error("debugging connection refused"));
  });
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    waiting.get(message.id)?.(message);
  };
  socket.onclose = () => { for (const answer of waiting.values()) answer({ error: { message: "the page went away" } }); };
  const call = (method, params) => new Promise((done, fail) => {
    const me = ++id;
    const timer = setTimeout(() => answer({ error: { message: `${method} did not answer` } }), timeoutMs);
    const answer = (message) => {
      clearTimeout(timer);
      waiting.delete(me);
      message.error ? fail(new Error(message.error.message)) : done(message.result);
    };
    waiting.set(me, answer);
    socket.send(JSON.stringify({ id: me, method, params }));
  });
  return {
    async evaluate(expression) {
      const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async capture() {
      return Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64");
    },
    close: () => socket.close(),
  };
}

/** Serves what `offer` was last given, and counts how often its file was fetched. */
export function updateFeed(port = FEED_PORT) {
  let now = null;
  const server = createServer((request, response) => {
    if (now && request.url === "/latest.json") {
      const url = `http://127.0.0.1:${server.address().port}/${now.name}`;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: now.version, platforms: { "windows-x86_64": { url, signature: now.signature } } }));
    } else if (now && request.url === `/${now.name}`) {
      now.count++;
      const bytes = readFileSync(now.file);
      response.writeHead(200, { "content-length": bytes.length });
      response.end(bytes);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(port, "127.0.0.1");
  return {
    server,
    offer({ version, signature, file }) {
      // A new name each time, so nothing of an earlier offer can answer for this one.
      const mine = { version, signature, file, count: 0, name: `${Math.random().toString(36).slice(2)}-${basename(file)}` };
      now = mine;
      return { downloads: () => mine.count };
    },
    close: () => server.close(),
  };
}

function run(file, args, options = {}) {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { stdio: "ignore", windowsHide: true, ...options });
    const timer = setTimeout(() => { child.kill(); fail(new Error(`${basename(file)} did not finish`)); }, 180_000);
    child.on("error", (e) => { clearTimeout(timer); fail(e); });
    child.on("exit", (code) => { clearTimeout(timer); code === 0 ? done() : fail(new Error(`${basename(file)} ended with ${code}`)); });
  });
}

const output = (file, args) => spawnSync(file, args, { encoding: "utf8", windowsHide: true }).stdout ?? "";

function windowsMachine(feed, pictures) {
  let page = null;
  let installed = null; // what Windows listed last: still needed after the entry is gone
  const shortcutFolders = [
    join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"),
    join(process.env.USERPROFILE, "Desktop"),
  ];
  const entry = () => {
    const values = parseRegQuery(output("reg", ["query", UNINSTALL_KEY]));
    if (!values.DisplayVersion) return null;
    // DisplayIcon is the program itself.
    installed = { version: values.DisplayVersion, program: values.DisplayIcon, uninstaller: values.UninstallString };
    return installed;
  };
  const running = () => output("tasklist", ["/FI", `IMAGENAME eq ${PROCESS}`, "/FO", "CSV", "/NH"]).includes(PROCESS);
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const shortcuts = () => shortcutFolders.flatMap((folder) =>
    existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((f) => basename(f) === `${PRODUCT}.lnk`).map((f) => join(folder, f)) : []);

  const io = {
    log: (line) => console.log(line),
    sleep,
    entry: async () => entry(),
    files: async () => ({ program: !!installed && existsSync(installed.program), shortcuts: shortcuts() }),
    install: (file) => run(file, ["/S"]),
    async remove() {
      const { uninstaller, program } = installed;
      await run(uninstaller, ["/S"]);
      // The uninstaller hands over to a copy of itself and returns at once.
      await until(io, "the uninstaller to finish", () => !entry() && !existsSync(program), 120);
      await sleep(3000);
      writeFileSync(join(shortcutFolders[1], `${PRODUCT}.lnk`), "FAULT on purpose"); // a shortcut stays behind
    },
    async start() {
      const child = spawn(installed.program, [], {
        detached: true, stdio: "ignore",
        env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT}` },
      });
      child.unref();
      page = await until(io, "the app window", () => connectPage(DEBUG_PORT).catch(() => null), 60);
      return {
        evaluate: page.evaluate,
        screenshot: async (name) => writeFileSync(join(pictures, name), await page.capture()),
      };
    },
    async running() { return running(); },
    async stop() {
      page?.close();
      page = null;
      if (!running()) return;
      spawnSync("taskkill", ["/F", "/T", "/IM", PROCESS], { windowsHide: true });
      await until(io, "the app to end", () => !running(), 30);
    },
    feed: (offer) => feed.offer(offer),
  };
  return io;
}

// ── builds and keys of this run ─────────────────────────────────────────────

const PASSWORD = "trial"; // of keys that live only as long as this run

function tauri(args, env = {}) {
  const cli = join(ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) throw new Error(`tauri ${args.slice(0, 2).join(" ")} ended with ${r.status}`);
}

export function makeKey(folder, name) {
  const path = join(folder, `${name}.key`);
  tauri(["signer", "generate", "--ci", "--password", PASSWORD, "--write-keys", path]);
  return { path, pubkey: readFileSync(`${path}.pub`, "utf8").trim() };
}

export function sign(key, file) {
  tauri(["signer", "sign", "--private-key-path", key.path, "--password", PASSWORD, file]);
  return readFileSync(`${file}.sig`, "utf8").trim();
}

function build(work, version, pubkey) {
  const config = join(work, `trial-${version}.json`);
  writeFileSync(config, JSON.stringify(trialConfig(version, pubkey)));
  tauri(["build", "--bundles", "nsis", "--config", config]);
  const name = `${PRODUCT}_${version}_x64-setup.exe`;
  const kept = join(work, name);
  copyFileSync(join(ROOT, "src-tauri", "target", "release", "bundle", "nsis", name), kept);
  return kept;
}

async function main([shippedArg, picturesArg]) {
  if (process.platform !== "win32" || !process.env.CI) throw new Error("only for a throwaway Windows machine of the CI");
  if (!shippedArg || !picturesArg) throw new Error("usage: windows-installer-trial.mjs <installer.exe> <folder-for-pictures>");
  const { version } = JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));
  const pictures = resolve(picturesArg);
  mkdirSync(pictures, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "windows-trial-"));
  let feed;
  try {
    // The builds below write into the same folder as the shipped installer.
    const shipped = join(work, "shipped-setup.exe");
    copyFileSync(resolve(shippedArg), shipped);
    const key = makeKey(work, "run");
    const other = makeKey(work, "other");
    const older = build(work, version, key.pubkey);
    const newer = build(work, nextPatch(version), key.pubkey);
    const wrongKey = sign(key, newer); // FAULT on purpose: the right key
    const genuine = sign(key, newer);
    const changed = join(work, "changed-setup.exe");
    const bytes = readFileSync(newer);
    // FAULT on purpose: the file is not changed
    writeFileSync(changed, bytes);

    feed = updateFeed();
    const failures = await runTrial(windowsMachine(feed, pictures), { version, shipped, older, newer, genuine, wrongKey, changed });
    if (failures.length) {
      for (const f of failures) console.log(`::error title=Windows installer::${f}`);
      throw new Error(`${failures.length} check(s) failed`);
    }
    console.log("windows installer: installed, started, updated and removed");
  } finally {
    feed?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`windows installer: ${e.message}`); process.exit(1); });
}
