import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCALES, MESSAGES, makeT } from "../i18n";
import { createMemoryKeyVault } from "../keyvault";
import {
  CHECK_INTERVAL_MS, LATEST_URL, UPDATE_DISMISSED_KEY, UPDATE_FLAG_KEY, UPDATE_LAST_KEY, bannerVisible, checkDue, checkForUpdate,
  compareSemver, createUpdateChecker, isReleaseUrl, isUpdateEnabled, parseSemver, validateRelease, type FetchFn,
} from "../update";
import {
  SETUP_DONE_KEY, SETUP_FLAG_KEY, computerReady, isSetupDone, isSetupEnabled, mapPermissions, planSteps, readHostStatus, readMic, requestMic, summarize,
  type PermId,
} from "../setup";
import { mountSetup } from "../setup-view";
import { buildAbout, mountUpdate, openReleasePage } from "../update-view";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const REL = "https://github.com/kocakkmustafa/braavolabs-desktop/releases/tag/v1.2.0";
const release = (over: Record<string, unknown> = {}) => ({ tag_name: "v1.2.0", html_url: REL, draft: false, prerelease: false, name: "<img src=x onerror=alert(1)>", body: "notes", ...over });
const ok = (body: unknown): ReturnType<FetchFn> => Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const mem = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
};

const table = vi.hoisted(() => [] as unknown[]);
vi.mock("../tool-call-table", () => ({ TOOL_CALL_TABLE: table }));

describe("semver and answer validation", () => {
  it("parses and compares versions, pre-releases below their release", () => {
    expect(parseSemver("v1.2.3")).toMatchObject({ major: 1, minor: 2, patch: 3, pre: null });
    for (const bad of ["1.2", "1.2.3.4", "latest", "", "1.2.x", "v", 5, null, "1.2.3 ", "1.2.3-"]) {
      if (bad === "1.2.3 ") expect(parseSemver(bad)).not.toBeNull(); // trimmed
      else expect(parseSemver(bad), String(bad)).toBeNull();
    }
    const c = (a: string, b: string) => compareSemver(parseSemver(a)!, parseSemver(b)!);
    expect(c("1.2.0", "1.1.9")).toBe(1);
    expect(c("1.10.0", "1.9.0")).toBe(1);
    expect(c("1.1.0", "1.1.0")).toBe(0);
    expect(c("2.0.0", "10.0.0")).toBe(-1);
    expect(c("1.2.0-rc.1", "1.2.0")).toBe(-1);
    expect(c("1.2.0-rc.2", "1.2.0-rc.10")).toBe(-1);
  });
  it("accepts only a full, public, https github.com/kocakkmustafa/ answer", () => {
    expect(validateRelease(release())).toEqual({ version: "1.2.0", url: REL });
    expect(validateRelease(release({ draft: true }))).toBeNull();
    expect(validateRelease(release({ prerelease: true }))).toBeNull();
    expect(validateRelease(release({ tag_name: "v1.2.0-beta.1" }))).toBeNull();
    expect(validateRelease(release({ tag_name: "nightly" }))).toBeNull();
    for (const html_url of ["http://github.com/kocakkmustafa/x", "https://github.com/evil/x", "https://github.com.evil.io/kocakkmustafa/x", "javascript:alert(1)", "https://github.com/kocakkmustafa/x y", "https://github.com/kocakkmustafa/../x", "https://github.com/kocakkmustafa/x@e.io", 5, null])
      expect(validateRelease(release({ html_url })), String(html_url)).toBeNull();
    for (const bad of [null, [], "x", 3, {}]) expect(validateRelease(bad)).toBeNull();
    expect(isReleaseUrl(REL)).toBe(true);
    expect(isReleaseUrl("https://github.com/kocakkmustafa/")).toBe(false);
  });
  it("is due once a day; a missing, broken or future time counts as due", () => {
    const now = 10 * CHECK_INTERVAL_MS;
    expect(checkDue(null, now)).toBe(true);
    expect(checkDue("abc", now)).toBe(true);
    expect(checkDue(String(now + 5), now)).toBe(true);
    expect(checkDue(String(now - 1000), now)).toBe(false);
    expect(checkDue(String(now - CHECK_INTERVAL_MS), now)).toBe(true);
  });
});

describe("the one request", () => {
  it("is a single anonymous GET to api.github.com", async () => {
    const fetchFn = vi.fn<FetchFn>(() => ok(release()));
    const r = await checkForUpdate("1.1.0", fetchFn);
    expect(r).toEqual({ kind: "newer", version: "1.2.0", url: REL });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(LATEST_URL);
    expect(url.startsWith("https://api.github.com/")).toBe(true);
    expect(init).toMatchObject({ method: "GET", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization|cookie|token/i);
  });
  it("says current for the same or an older release", async () => {
    expect(await checkForUpdate("1.2.0", () => ok(release()))).toEqual({ kind: "current" });
    expect(await checkForUpdate("1.3.0", () => ok(release()))).toEqual({ kind: "current" });
  });
  it("fails quietly on network errors, rate limits, odd bodies and oversized bodies", async () => {
    expect(await checkForUpdate("1.1.0", () => Promise.reject(new TypeError("offline")))).toEqual({ kind: "failed" });
    expect(await checkForUpdate("1.1.0", () => Promise.resolve({ ok: false, status: 403, text: async () => "{}" }))).toEqual({ kind: "failed" });
    expect(await checkForUpdate("1.1.0", () => Promise.resolve({ ok: false, status: 429, text: async () => "{}" }))).toEqual({ kind: "failed" });
    expect(await checkForUpdate("1.1.0", () => Promise.resolve({ ok: true, status: 200, text: async () => "<html>" }))).toEqual({ kind: "failed" });
    expect(await checkForUpdate("1.1.0", () => Promise.resolve({ ok: true, status: 200, text: async () => " ".repeat(600 * 1024) }))).toEqual({ kind: "failed" });
    expect(await checkForUpdate("1.1.0", () => ok(release({ draft: true })))).toEqual({ kind: "failed" });
    expect(await checkForUpdate("not-a-version", () => ok(release()))).toEqual({ kind: "failed" });
  });
});

describe("checker: at most one automatic request a day", () => {
  it("asks once, then only restores the last answer until a day has passed", async () => {
    const storage = mem();
    let t = 1_000_000_000_000;
    const fetchFn = vi.fn<FetchFn>(() => ok(release()));
    const mk = () => createUpdateChecker({ current: "1.1.0", storage, fetchFn, now: () => t });
    const a = mk();
    await a.auto();
    expect(a.state()).toMatchObject({ phase: "newer", version: "1.2.0", url: REL });
    expect(bannerVisible(a.state())).toBe(true);
    t += 60_000;
    const b = mk(); // a restart within the day
    await b.auto();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(b.state()).toMatchObject({ phase: "newer", version: "1.2.0" });
    t += CHECK_INTERVAL_MS;
    await b.auto();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it("does not retry a failing network more than once a day, and the install of the new version clears the banner", async () => {
    const storage = mem();
    const t = 5_000_000_000_000;
    const fail = vi.fn<FetchFn>(() => Promise.reject(new TypeError("offline")));
    const c = createUpdateChecker({ current: "1.1.0", storage, fetchFn: fail, now: () => t });
    await c.auto(); await c.auto();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(c.state().phase).toBe("failed");
    expect(bannerVisible(c.state())).toBe(false); // silent in the main window
    const s2 = mem({ [UPDATE_LAST_KEY]: String(t - 1000), "bv.prefs.updateSeen": JSON.stringify({ version: "1.2.0", url: REL }) });
    const installed = createUpdateChecker({ current: "1.2.0", storage: s2, fetchFn: fail, now: () => t });
    await installed.auto();
    expect(installed.state().phase).toBe("current");
  });
  it("'Later' hides this version only; a newer one shows again; manual check ignores the day limit", async () => {
    const storage = mem();
    const fetchFn = vi.fn<FetchFn>(() => ok(release()));
    const c = createUpdateChecker({ current: "1.1.0", storage, fetchFn, now: () => 42_000_000_000_000 });
    await c.auto();
    c.dismiss();
    expect(storage.m.get(UPDATE_DISMISSED_KEY)).toBe("1.2.0");
    expect(bannerVisible(c.state())).toBe(false);
    await c.manual();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(bannerVisible(c.state())).toBe(false);
    fetchFn.mockImplementation(() => ok(release({ tag_name: "v1.3.0", html_url: "https://github.com/kocakkmustafa/braavolabs-desktop/releases/tag/v1.3.0" })));
    await c.manual();
    expect(bannerVisible(c.state())).toBe(true);
  });
  it("works when storage throws", async () => {
    const storage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    const c = createUpdateChecker({ current: "1.1.0", storage, fetchFn: () => ok(release()), now: () => 1 });
    await expect(c.auto()).resolves.toBeUndefined();
    expect(c.state().phase).toBe("newer");
  });
});

describe("review fixes", () => {
  it("keeps offering a known newer version when a later check fails, and cleans up subscriptions", async () => {
    stubDom();
    const storage = mem();
    let body: Record<string, unknown> | Error = release();
    const fetchFn: FetchFn = () => (body instanceof Error ? Promise.reject(body) : ok(body));
    const c = createUpdateChecker({ current: "1.1.0", storage, fetchFn, now: () => 9e12 });
    await c.auto();
    body = new TypeError("offline");
    await c.manual();
    expect(c.state()).toMatchObject({ phase: "failed", version: "1.2.0", url: REL });
    expect(bannerVisible(c.state())).toBe(true);
    const ui = mountUpdate({ t: makeT("en"), version: "1.1.0", storage: mem(), fetchFn: () => ok(release()), now: () => 9e12 }, { getItem: (k: string) => (k === UPDATE_FLAG_KEY ? "1" : null) })!;
    await flush();
    const about = ui.about() as unknown as El & { dispose(): void };
    ui.dispose();
    const before = about.text();
    await ui.checker.manual(); await flush();
    expect(about.text()).toBe(before); // no longer subscribed
  });
  it("refuses a declared length over the limit and cuts a stream at the limit", async () => {
    const big = { ok: true, status: 200, headers: { get: () => String(600 * 1024) }, text: async () => JSON.stringify(release()) };
    expect(await checkForUpdate("1.1.0", () => Promise.resolve(big))).toEqual({ kind: "failed" });
    const chunk = new Uint8Array(100 * 1024);
    let reads = 0; const cancel = vi.fn();
    const streaming = { ok: true, status: 200, text: async () => "", body: { getReader: () => ({ read: async () => (++reads < 100 ? { done: false, value: chunk } : { done: true }), cancel }) } };
    expect(await checkForUpdate("1.1.0", () => Promise.resolve(streaming))).toEqual({ kind: "failed" });
    expect(reads).toBeLessThan(10);
    expect(cancel).toHaveBeenCalled();
    const bytes = new TextEncoder().encode(JSON.stringify(release()));
    let sent = false;
    const small = { ok: true, status: 200, text: async () => "", body: { getReader: () => ({ read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })), cancel: () => {} }) } };
    expect(await checkForUpdate("1.1.0", () => Promise.resolve(small))).toMatchObject({ kind: "newer" });
  });
  it("re-reads the permission state when the window gets focus again", async () => {
    stubDom();
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("addEventListener", (n: string, h: () => void) => listeners.set(n, h));
    vi.stubGlobal("removeEventListener", (n: string) => listeners.delete(n));
    let st = { supported: true, accessibility: false, screenRecording: false };
    const ui = mountSetup({ t: makeT("en"), invoke: async (cmd) => (cmd === "computer_status" ? st : undefined), vault: createMemoryKeyVault(), providers: ["anthropic"], storage: mem() });
    await ui.ready; await flush();
    const el = ui.element as unknown as El;
    expect(el.text()).not.toContain("Allowed");
    expect(el.text()).not.toContain("quit and reopen");
    await el.all().filter(e => e.tag === "button" && e.textContent === "Allow")[0].click(); await flush(); // screen recording: asked, host still says no
    expect(el.text()).toContain("quit and reopen"); // existing Screen Recording note
    st = { supported: true, accessibility: true, screenRecording: true }; // the user allowed them in System Settings
    listeners.get("focus")!(); await flush();
    expect(el.text()).toContain("Allowed");
    ui.dispose();
    expect(listeners.has("focus")).toBe(false);
  });
});

describe("flags are default OFF and never set in code", () => {
  it("needs the literal 1", () => {
    for (const [on, f, key] of [[isUpdateEnabled, UPDATE_FLAG_KEY, "bv.flags.updateBanner"], [isSetupEnabled, SETUP_FLAG_KEY, "bv.flags.setup"]] as const) {
      expect(f).toBe(key);
      expect(on({ getItem: () => null })).toBe(false);
      expect(on({ getItem: () => "true" })).toBe(false);
      expect(on({ getItem: () => { throw new Error("x"); } })).toBe(false);
      expect(on({ getItem: (k) => (k === key ? "1" : null) })).toBe(true);
    }
    for (const f of readdirSync(new URL("..", import.meta.url)).filter(n => n.endsWith(".ts")))
      expect(read(`../${f}`), f).not.toMatch(/setItem\(\s*(UPDATE_FLAG_KEY|SETUP_FLAG_KEY|["']bv\.flags\.(setup|updateBanner))/);
    expect(read("../update.ts")).not.toMatch(/UPDATE_FLAG_KEY[^;\n]*(\?\?|\|\|)\s*["']1["']/);
  });
  it("flag off: no banner object, no checker and no network request", async () => {
    const fetchFn = vi.fn<FetchFn>(() => ok(release()));
    expect(mountUpdate({ t: makeT("en"), version: "1.1.0", fetchFn }, { getItem: () => null })).toBeNull();
    await Promise.resolve();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("ui.ts creates the setup, banner and checker only through the flag-gated modules", () => {
    const ui = read("../ui.ts");
    expect(ui.match(/mountUpdate\(/g)).toHaveLength(1);
    expect(ui.match(/mountSetup\(/g)).toHaveLength(1);
    expect(ui).toMatch(/if \(isSetupEnabled\(\) && !isSetupDone\(\)\) \{\s*const setup = setupUi = mountSetup\(/);
    expect(ui).not.toMatch(/createUpdateChecker|checkForUpdate|api\.github\.com/);
    const updateView = read("../update-view.ts");
    expect(updateView).toMatch(/const mode = updateMode\(flagStorage\);\s*if \(mode === "off"\) return null;/);
    expect(updateView).toContain('if (mode === "auto") void (engine ? engine.check() : checker.auto());');
  });
});

// ── a tiny DOM, as in inbox-ui.test.ts ──────────────────────────────────────
class El {
  textContent = ""; className = ""; disabled = false; hidden = false; type = ""; value = ""; placeholder = ""; autocomplete = ""; tabIndex = 0;
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, (e?: unknown) => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: (e?: unknown) => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  focus() { Object.assign(document, { activeElement: this }); }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
  text(): string { return [this.textContent, ...this.children.map(c => c.text())].join(" "); }
  button(label: string) { const b = this.all().find(e => e.tag === "button" && e.textContent === label); if (!b) throw new Error(`no button ${label}`); return b; }
  hasButton(label: string) { return this.all().some(e => e.tag === "button" && e.textContent === label); }
  click() { return this.handlers.get("click")?.(); }
}
const stubDom = () => vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
afterEach(() => { vi.unstubAllGlobals(); });

describe("permission rows come from real reports", () => {
  const host = { supported: true, accessibility: false, screenRecording: true };
  const none = new Set<PermId>();
  it("maps the host answer and the microphone answer, never inventing a grant", () => {
    expect(mapPermissions(host, "unknown", none, none)).toEqual([{ id: "screen", state: "granted" }, { id: "accessibility", state: "needed" }, { id: "microphone", state: "needed" }]);
    expect(mapPermissions(host, "unknown", new Set<PermId>(["microphone"]), none)[2].state).toBe("pending");
    expect(mapPermissions(host, "granted", none, none)[2].state).toBe("granted");
    expect(mapPermissions(host, "denied", none, none)[2].state).toBe("notGranted");
    expect(mapPermissions(host, "unknown", new Set<PermId>(["accessibility"]), none)[1].state).toBe("pending"); // asked, still not granted: neutral, not red
    expect(mapPermissions(host, "unknown", none, new Set<PermId>(["accessibility"]))[1].state).toBe("later");
    expect(mapPermissions({ ...host, accessibility: true }, "unknown", new Set<PermId>(["accessibility"]), none)[1].state).toBe("granted");
  });
  it("computer control is ready only when both host permissions are granted (the microphone does not count)", () => {
    expect(computerReady(mapPermissions({ supported: true, accessibility: true, screenRecording: true }, "prompt", none, none))).toBe(true);
    expect(computerReady(mapPermissions(host, "granted", none, none))).toBe(false);
  });
  it("never infers readiness from missing, duplicate or unsupported host permissions", () => {
    const screen = { id: "screen", state: "granted" } as const;
    expect(computerReady([])).toBe(false);
    expect(computerReady([screen])).toBe(false);
    expect(computerReady([screen, screen, { id: "microphone", state: "granted" }])).toBe(false);
    expect(computerReady(mapPermissions({ supported: false, accessibility: true, screenRecording: true }, "granted", none, none))).toBe(false);
    expect(summarize({ supported: true, rows: [], keyProvider: null }, makeT("en"))[0].tone).not.toBe("done");
  });
  it("reads an unknown host answer defensively and plans the steps", () => {
    expect(readHostStatus(null)).toBeNull();
    expect(readHostStatus({ accessibility: true })).toBeNull();
    expect(readHostStatus({ supported: true, accessibility: "yes" })).toEqual({ supported: true, accessibility: false, screenRecording: false });
    expect(planSteps({ supported: true, hasKey: false })).toEqual(["permissions", "key", "ready"]);
    expect(planSteps({ supported: true, hasKey: true })).toEqual(["permissions", "ready"]);
    expect(planSteps({ supported: false, hasKey: false })).toEqual(["key", "ready"]);
    expect(planSteps({ supported: false, hasKey: true })).toEqual(["ready"]);
  });
  it("reads and asks for the microphone through the webview, true only when really granted", async () => {
    expect(await readMic(undefined)).toBe("unknown");
    expect(await readMic({ permissions: { query: async () => ({ state: "granted" }) } })).toBe("granted");
    expect(await readMic({ permissions: { query: async () => ({ state: "weird" }) } })).toBe("unknown");
    expect(await readMic({ permissions: { query: async () => { throw new Error("x"); } } })).toBe("unknown");
    const stop = vi.fn();
    expect(await requestMic({ mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await requestMic({ mediaDevices: { getUserMedia: async () => { throw new Error("denied"); } } })).toBe(false);
    expect(await requestMic(undefined)).toBe(false);
  });
  it("summarises with what is known; off macOS it says macOS only", () => {
    const t = makeT("en");
    expect(summarize({ supported: false, rows: [], keyProvider: null }, t).map(r => r.text)).toEqual(["Computer control is available on macOS only.", "No key added yet"]);
    const s = summarize({ supported: true, rows: mapPermissions(host, "unknown", none, none), keyProvider: "anthropic" }, t);
    expect(s[0]).toMatchObject({ tone: "err", text: "1 of 3 permissions allowed" });
    expect(s[1]).toMatchObject({ tone: "done", text: "anthropic key saved" });
  });
});

describe("setup flow (flag on)", () => {
  const t = makeT("en");
  const status = (over: Record<string, unknown> = {}) => ({ supported: true, accessibility: false, screenRecording: false, apps: [], allowApps: [], session: null, ...over });
  const phone = t("setup.finish") + " · " + t("settings.page.companion");
  it("hands off once to phone settings only from a current ready screen", async () => {
    stubDom();
    let active = true;
    const storage = mem(), onPairPhone = vi.fn(), onClose = vi.fn(), onLocalChat = vi.fn();
    const ui = mountSetup({ t, vault: createMemoryKeyVault(), storage, providers: ["openai"],
      onPairPhone, onClose, onLocalChat, current: () => active });
    await ui.ready;
    const el = ui.element as unknown as El;
    expect(el.hasButton(phone)).toBe(false);
    el.button(t("setup.key.later")).click();
    expect(el.text()).toContain(t("pair.qr"));
    const open = el.button(phone);
    active = false;
    open.click();
    expect(isSetupDone(storage)).toBe(false);
    expect(onPairPhone).not.toHaveBeenCalled();
    active = true;
    open.click(); open.click();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onPairPhone).toHaveBeenCalledOnce();
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onPairPhone.mock.invocationCallOrder[0]);
    expect(onLocalChat).not.toHaveBeenCalled();
    expect(isSetupDone(storage)).toBe(true);
  });

  it("opens local chat once after skipping a provider key, without vault writes", async () => {
    stubDom();
    const vault = createMemoryKeyVault(), storage = mem();
    const add = vi.spyOn(vault, "add"), onLocalChat = vi.fn(), onClose = vi.fn();
    const ui = mountSetup({ t, vault, storage, providers: ["openai"], onLocalChat, onClose });
    await ui.ready;
    const el = ui.element as unknown as El;
    expect(el.text()).toContain("Ollama");
    el.button(t("setup.key.later")).click();
    expect(el.hasButton(phone)).toBe(false);
    const open = el.button(t("setup.localChat"));
    expect(onLocalChat).not.toHaveBeenCalled();
    open.click(); open.click();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onLocalChat).toHaveBeenCalledOnce();
    expect(add).not.toHaveBeenCalled();
    expect(isSetupDone(storage)).toBe(true);
  });

  it("walks permissions, key and ready; the key goes to the vault and the field is cleared; Finish remembers it", async () => {
    stubDom();
    const vault = createMemoryKeyVault();
    const storage = mem();
    const calls: string[] = [];
    let st = status();
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push(cmd + (args ? ":" + JSON.stringify(args) : ""));
      if (cmd === "computer_status") return st;
      if (cmd === "computer_request_access") { if (args?.kind === "screen") st = status({ screenRecording: true }); return true; }
      return undefined;
    });
    const onClose = vi.fn();
    const ui = mountSetup({ t, invoke, vault, providers: ["anthropic", "openai"], nav: undefined, storage, onClose });
    await ui.ready; await flush();
    const el = ui.element as unknown as El;
    expect(el.text()).toContain("1 · Permissions");
    expect(el.text()).toContain("2 · Provider key");
    expect(el.text()).toContain("3 · Ready");
    expect(el.all().find(e => e.attrs["aria-current"] === "step")?.text()).toContain("Permissions");
    expect(el.hasButton("Continue")).toBe(false);
    await el.all().filter(e => e.tag === "button" && e.textContent === "Allow")[0].click(); await flush();
    expect(calls).toContain('computer_request_access:{"kind":"screen"}');
    expect(el.text()).toContain("Allowed"); // screen recording, as the host now reports
    await el.all().filter(e => e.tag === "button" && e.textContent === "Allow")[0].click(); await flush();
    expect(el.text()).toContain("Waiting for you"); // asked, still not granted: neutral
    expect(el.text()).not.toContain("■");
    expect(el.hasButton("Open System Settings")).toBe(true);
    el.button("Open System Settings").click(); await flush();
    expect(calls).toContain('computer_open_settings:{"pane":"accessibility"}');
    await el.button("Continue without computer control").click(); await flush();
    expect(el.text()).toContain("Model provider key");
    const input = el.all().find(e => e.tag === "input")!;
    const select = el.all().find(e => e.tag === "select")!;
    select.value = "openai"; input.value = "sk-test-0123456789";
    await el.button("Save and continue").click(); await flush();
    expect(await vault.list()).toEqual([{ provider: "openai", masked: "sk-t…6789" }]);
    expect(input.value).toBe("");
    expect(el.text()).not.toContain("sk-test");
    expect(el.text()).toContain("You are ready");
    expect(el.text()).toContain("openai key saved");
    expect(el.text()).toContain("1 of 3 permissions allowed");
    expect(isSetupDone(storage)).toBe(false);
    el.button("Finish").click();
    expect(isSetupDone(storage)).toBe(true);
    expect(storage.m.get(SETUP_DONE_KEY)).toBe("1");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(calls.some(c => /sk-test/.test(c))).toBe(false);
  });
  it("'Not now' postpones a row; the key step is skipped when a key exists; Back and Fix go back", async () => {
    stubDom();
    const vault = createMemoryKeyVault();
    await vault.add("anthropic", "abcdefghijkl");
    const ui = mountSetup({ t, invoke: async (cmd) => (cmd === "computer_status" ? status() : undefined), vault, providers: ["anthropic"], storage: mem() });
    await ui.ready; await flush();
    const el = ui.element as unknown as El;
    expect(el.text()).not.toContain("Provider key");
    el.all().filter(e => e.tag === "button" && e.textContent === "Not now")[0].click();
    expect(el.text()).toContain("Later");
    el.button("Continue without computer control").click();
    expect(el.text()).toContain("You are ready");
    el.button("Fix").click();
    expect(el.text()).toContain("Give Valar permissions");
  });
  it("retries an unreadable first report from Ready and restores the missing permission step", async () => {
    stubDom();
    const invoke = vi.fn().mockRejectedValueOnce(new Error("unreadable"))
      .mockResolvedValueOnce(null).mockResolvedValueOnce(status());
    const vault = createMemoryKeyVault();
    await vault.add("openai", "synthetic-value");
    const ui = mountSetup({ t, invoke, vault, providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    expect(el.text()).toContain(t("common.unknown"));
    expect(el.hasButton(t("setup.fix"))).toBe(false);
    el.button(t("panel.retry")).click(); await flush();
    expect(el.text()).toContain(t("common.unknown"));
    el.button(t("panel.retry")).click(); await flush();
    expect(el.hasButton(t("panel.retry"))).toBe(false);
    expect(el.text()).toContain(t("setup.ready.title"));
    const stepList = el.all().find(e => e.tag === "nav")?.text();
    expect(stepList).toContain(t("setup.step.permissions"));
    expect(stepList).not.toContain(t("setup.step.key"));
    el.button(t("setup.fix")).click();
    expect(el.text()).toContain(t("setup.perm.title"));
    expect(el.hasButton(t("setup.skipComputer"))).toBe(true);
    el.button(t("setup.skipComputer")).click();
    expect(el.text()).toContain(t("setup.ready.title"));
    expect(invoke.mock.calls).toEqual(Array(3).fill(["computer_status"]));
    ui.dispose();
  });
  it("keeps the current key form on focus recovery and offers the recovered permission step in Ready", async () => {
    stubDom();
    let focus!: () => void;
    vi.stubGlobal("addEventListener", (event: string, fn: () => void) => { if (event === "focus") focus = fn; });
    const invoke = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(status());
    const ui = mountSetup({ t, invoke, vault: createMemoryKeyVault(), providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    const field = el.all().find(e => e.tag === "input");
    if (!field) throw Error("missing provider input");
    field.value = "synthetic-draft";
    focus(); await flush();
    expect(el.all().find(e => e.tag === "input")).toBe(field);
    el.button(t("setup.key.later")).click();
    focus(); await flush();
    expect(el.text()).toContain(t("setup.ready.title"));
    expect(el.all().filter(e => e.tag === "button" && e.textContent === t("setup.fix"))).toHaveLength(2);
    el.button(t("setup.fix")).click();
    expect(el.text()).toContain(t("setup.perm.title"));
    el.button(t("setup.skipComputer")).click();
    expect(el.text()).toContain(t("setup.key.title"));
    expect(el.all().find(e => e.tag === "input")?.value).not.toBe("synthetic-draft");
    ui.dispose();
  });
  it("updates the summary actions on focus when support becomes known or unavailable", async () => {
    stubDom();
    let focus!: () => void;
    vi.stubGlobal("addEventListener", (event: string, fn: () => void) => { if (event === "focus") focus = fn; });
    const invoke = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(status())
      .mockResolvedValueOnce(status({ supported: false }));
    const ui = mountSetup({ t, invoke, vault: createMemoryKeyVault(), providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.key.later")).click();
    focus(); await flush();
    expect(el.all().filter(e => e.tag === "button" && e.textContent === t("setup.fix"))).toHaveLength(2);
    focus(); await flush();
    expect(el.text()).toContain(t("setup.sum.macOnly"));
    expect(el.all().filter(e => e.tag === "button" && e.textContent === t("setup.fix"))).toHaveLength(1);
    el.button(t("setup.back")).click();
    expect(el.text()).toContain(t("setup.key.title"));
    expect(el.hasButton(t("setup.back"))).toBe(false);
    ui.dispose();
  });
  it("does not offer a permission retry without a host or after explicit unsupported status", async () => {
    stubDom();
    for (const invoke of [undefined, vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(status({ supported: false }))]) {
      const ui = mountSetup({ t, invoke, vault: createMemoryKeyVault(), providers: ["openai"], storage: mem() });
      await ui.ready;
      const el = ui.element as unknown as El;
      el.button(t("setup.key.later")).click();
      if (invoke) {
        el.button(t("panel.retry")).click(); await flush();
        expect(el.text()).toContain(t("setup.sum.macOnly"));
      }
      expect(el.hasButton(t("panel.retry"))).toBe(false);
      expect(el.all().filter(e => e.tag === "button" && e.textContent === t("setup.fix"))).toHaveLength(1);
      ui.dispose();
    }
  });
  it("loses readiness on an unreadable refresh and recovers only after explicit grants", async () => {
    stubDom();
    let focus!: () => void;
    vi.stubGlobal("addEventListener", (event: string, fn: () => void) => { if (event === "focus") focus = fn; });
    const granted = status({ screenRecording: true, accessibility: true });
    const invoke = vi.fn().mockResolvedValueOnce(granted).mockRejectedValueOnce(new Error("unreadable")).mockResolvedValueOnce(granted);
    const ui = mountSetup({ t, invoke, vault: createMemoryKeyVault(), providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    expect(el.text()).toContain(t("setup.perm.footReady"));
    focus(); await flush();
    expect(el.text()).not.toContain(t("setup.perm.footReady"));
    expect(el.hasButton(t("setup.next"))).toBe(false);
    expect(el.hasButton(t("setup.skipComputer"))).toBe(true);
    el.button(t("panel.retry")).click(); await flush();
    expect(el.text()).toContain(t("setup.perm.footReady"));
    ui.dispose();
  });
  it("ignores an earlier grant that arrives after a newer permission check", async () => {
    stubDom();
    let focus!: () => void;
    vi.stubGlobal("addEventListener", (event: string, fn: () => void) => { if (event === "focus") focus = fn; });
    let late!: (value: unknown) => void;
    const invoke = vi.fn().mockResolvedValueOnce(status())
      .mockImplementationOnce(() => new Promise(resolve => { late = resolve; })).mockResolvedValueOnce(status());
    const ui = mountSetup({ t, invoke, vault: createMemoryKeyVault(), providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    focus(); focus(); await flush();
    late(status({ accessibility: true, screenRecording: true })); await flush();
    expect(el.text()).not.toContain(t("setup.perm.footReady"));
    expect(el.hasButton(t("setup.skipComputer"))).toBe(true);
    ui.dispose();
  });
  it("summarizes an existing provider using only known names from the masked list", async () => {
    stubDom();
    const vault = { ...createMemoryKeyVault(), get: vi.fn(), list: vi.fn(async () => [
      { provider: "untrusted-label", masked: "hidden" }, { provider: "openai", masked: "hidden" },
    ]) };
    const ui = mountSetup({ t, invoke: async () => status({ supported: false }), vault, providers: ["anthropic", "openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    expect(el.text()).toContain("openai key saved");
    expect(el.text()).not.toMatch(/untrusted-label|hidden|No key added yet/);
    expect(el.all().some(e => e.tag === "input")).toBe(false);
    expect(vault.list).toHaveBeenCalledOnce();
    expect(vault.get).not.toHaveBeenCalled();
    ui.dispose();
  });
  it("keeps the key step and Fix available when only an unknown provider exists", async () => {
    stubDom();
    const vault = { ...createMemoryKeyVault(), list: async () => [{ provider: "untrusted-label", masked: "hidden" }] };
    const ui = mountSetup({ t, invoke: async () => status({ supported: false }), vault, providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    expect(el.hasButton(t("setup.key.save"))).toBe(true);
    el.button(t("setup.key.later")).click();
    expect(el.text()).toContain(t("common.unknown"));
    expect(el.text()).not.toMatch(/untrusted-label|hidden|key saved|No key added yet/);
    el.button(t("setup.fix")).click();
    expect(el.hasButton(t("setup.key.save"))).toBe(true);
    ui.dispose();
  });
  it("summarizes the submitted provider even if selection changes during save", async () => {
    stubDom();
    let finish!: () => void;
    const add = vi.fn((_provider: string, _value: string) => new Promise<void>(resolve => { finish = resolve; }));
    const ui = mountSetup({ t, vault: { ...createMemoryKeyVault(), add }, providers: ["anthropic", "openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    const select = el.all().find(e => e.tag === "select")!;
    select.value = "openai";
    el.all().find(e => e.tag === "input")!.value = "synthetic-value";
    el.button(t("setup.key.save")).click();
    select.value = "anthropic";
    finish(); await flush();
    expect(add).toHaveBeenCalledExactlyOnceWith("openai", "synthetic-value");
    expect(el.text()).toContain("openai key saved");
    expect(el.text()).not.toMatch(/anthropic key saved|synthetic-value/);
    ui.dispose();
  });
  it("does not turn failed checks into an unsupported host or an empty vault", async () => {
    stubDom();
    const vault = { ...createMemoryKeyVault(), list: async () => { throw Error("synthetic failure"); } };
    const ui = mountSetup({ t, invoke: async () => null, vault, providers: ["openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.key.later")).click();
    expect(el.text()).not.toContain(t("setup.sum.macOnly"));
    expect(el.text()).not.toContain(t("setup.sum.keyLater"));
    expect(el.all().filter(e => e.textContent === t("common.unknown"))).toHaveLength(2);
    ui.dispose();
  });
  it("off macOS the permission step does not exist and the summary says macOS only", async () => {
    stubDom();
    const ui = mountSetup({ t, invoke: async () => status({ supported: false }), vault: createMemoryKeyVault(), providers: ["anthropic"], storage: mem() });
    await ui.ready; await flush();
    const el = ui.element as unknown as El;
    expect(el.text()).not.toContain("Permissions");
    expect(el.text()).toContain("Model provider key");
    el.button("Add later").click();
    expect(el.text()).toContain("Computer control is available on macOS only.");
    expect(el.text()).not.toContain(t("setup.perm.footWait"));
    expect(el.text()).toContain(t("setup.sum.keyLater"));
  });
  it("a supported Windows or Linux host has no permission step and no line that says macOS only", async () => {
    stubDom();
    const ui = mountSetup({ t, invoke: async () => ({ ...status({}), platform: { os: "windows" } }), vault: createMemoryKeyVault(), providers: ["anthropic"], storage: mem() });
    await ui.ready; await flush();
    const el = ui.element as unknown as El;
    expect(el.text()).not.toContain("Permissions");
    el.button("Add later").click();
    expect(el.text()).not.toContain(t("setup.sum.macOnly"));
    expect(el.text()).not.toContain(t("setup.perm.footWait"));
    expect(el.text()).toContain(t("setup.sum.keyLater"));
  });
  it("retries a failed save on the submitted provider with a cleared, focused input", async () => {
    stubDom();
    const add = vi.fn(async (_provider: string, _value: string) => {}).mockRejectedValueOnce(new Error("synthetic"));
    const ui = mountSetup({ t, vault: { ...createMemoryKeyVault(), add }, providers: ["anthropic", "openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    const input = el.all().find(e => e.tag === "input")!;
    el.all().find(e => e.tag === "select")!.value = "openai";
    input.value = "first";
    el.button(t("setup.key.save")).click(); await flush();
    expect(el.all().find(e => e.tag === "select")!.value).toBe("openai");
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    input.value = "second";
    el.button(t("setup.key.save")).click(); await flush();
    expect(add.mock.calls).toEqual([["openai", "first"], ["openai", "second"]]);
    expect(el.text()).toContain("openai key saved");
    ui.dispose();
  });

  it.each([true, false])("keeps the key form usable across a delayed permission result (save first: %s)", async saveFirst => {
    stubDom();
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const invoke = async (cmd: string) => cmd === "computer_status" ? status() : wait;
    const add = vi.fn(async (_provider: string, _value: string) => {});
    const ui = mountSetup({ t, invoke, vault: { ...createMemoryKeyVault(), add }, providers: ["anthropic", "openai"], storage: mem() });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button("Allow").click();
    el.button(t("setup.skipComputer")).click();
    const input = el.all().find(e => e.tag === "input")!;
    el.all().find(e => e.tag === "select")!.value = "openai";
    input.value = "synthetic";
    if (!saveFirst) {
      finish(); await flush();
      expect(el.all().find(e => e.tag === "input")).toBe(input);
    }
    el.button(t("setup.key.save")).click(); await flush();
    expect(add).toHaveBeenCalledExactlyOnceWith("openai", "synthetic");
    finish(); await flush();
    expect(el.text()).toContain("openai key saved");
    ui.dispose();
  });

  it("allows completion during a stalled save without sending twice or repainting after close", async () => {
    stubDom();
    let finish!: () => void;
    const add = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const onClose = vi.fn();
    const ui = mountSetup({ t, vault: { ...createMemoryKeyVault(), add }, providers: ["openai"], storage: mem(), onClose });
    await ui.ready;
    const el = ui.element as unknown as El;
    const input = el.all().find(e => e.tag === "input")!;
    input.value = "synthetic";
    el.button(t("setup.key.save")).click();
    expect(input.value).toBe("");
    expect(el.button(t("setup.next")).disabled).toBe(false);
    el.button(t("setup.next")).click();
    expect(el.text()).toContain(t("panel.saving"));
    el.button(t("setup.back")).click();
    expect(el.button(t("setup.key.save")).disabled).toBe(true);
    el.button(t("setup.next")).click();
    el.button(t("setup.finish")).click();
    const before = el.text();
    finish(); await flush();
    expect(add).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(el.text()).toBe(before);
  });

  it("a failed key save shows a plain message and never the key", async () => {
    stubDom();
    const vault = { ...createMemoryKeyVault(), add: async () => { throw new Error("boom sk-secret-xyz"); } };
    const ui = mountSetup({ t, vault, providers: ["anthropic"], storage: mem() });
    await ui.ready; await flush();
    const el = ui.element as unknown as El;
    el.all().find(e => e.tag === "input")!.value = "sk-secret-xyz";
    await el.button("Save and continue").click(); await flush();
    expect(el.text()).toContain("The key could not be saved.");
    expect(el.text()).not.toContain("sk-secret");
  });
});

describe("banner and About", () => {
  const flagOn = { getItem: (k: string) => (k === UPDATE_FLAG_KEY ? "1" : null) };
  it("shows the banner for a newer version; Download opens the release page through the host; Later hides it", async () => {
    stubDom();
    const invoke = vi.fn(async () => undefined);
    const fetchFn: FetchFn = () => ok(release());
    const ui = mountUpdate({ t: makeT("en"), version: "1.1.0", invoke, storage: mem(), fetchFn, now: () => 9e12 }, flagOn)!;
    await flush();
    const banner = ui.banner as unknown as El;
    expect(banner.hidden).toBe(false);
    expect(banner.text()).toContain("New version 1.2.0 available");
    expect(banner.text()).toContain("Download it and install it yourself.");
    banner.button("Download").click(); await flush();
    expect(invoke).toHaveBeenCalledWith("open_release_page", { url: REL });
    banner.button("Later").click();
    expect(banner.hidden).toBe(true);
  });
  it("renders nothing from the answer except the validated version: a hostile name or note never reaches the DOM", async () => {
    stubDom();
    const ui = mountUpdate({ t: makeT("en"), version: "1.1.0", storage: mem(), fetchFn: () => ok(release()), now: () => 9e12 }, flagOn)!;
    await flush();
    expect((ui.banner as unknown as El).text()).not.toMatch(/onerror|img|notes/);
    expect(await openReleasePage(vi.fn(), "https://evil.example/")).toBe(false);
    const invoke = vi.fn(async () => undefined);
    expect(await openReleasePage(invoke, "javascript:alert(1)")).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });
  it("About: version, up to date / new version / could not check with word, glyph and action; manual check", async () => {
    stubDom();
    let body: Record<string, unknown> | Error = release();
    const fetchFn = vi.fn<FetchFn>(() => (body instanceof Error ? Promise.reject(body) : ok(body)));
    const ui = mountUpdate({ t: makeT("en"), version: "1.1.0", storage: mem(), fetchFn, now: () => 9e12, formatDate: () => "TODAY" }, flagOn)!;
    await flush();
    const about = ui.about() as unknown as El;
    expect(about.text()).toContain("1.1.0");
    expect(about.text()).toContain("1.2.0 is available");
    expect(about.text()).toContain("TODAY");
    expect(about.hasButton("Download")).toBe(true);
    body = new TypeError("offline");
    await ui.checker.manual(); await flush();
    expect(about.text()).toContain("Could not check");
    expect(about.text()).toContain("■");
    expect(about.text()).toContain("TODAY · failed");
    body = release({ tag_name: "v1.1.0" });
    about.button("Try again").click(); await flush();
    expect(about.text()).toContain("You have the latest version");
    expect(about.hasButton("Check now")).toBe(true);
    expect(about.text()).toContain("You download and install a new version yourself.");
  });
  it("keeps the manual check in one live region and restores focus to its next action", async () => {
    stubDom();
    const fetchFn = vi.fn<FetchFn>().mockRejectedValueOnce(new Error("offline")).mockImplementation(() => ok(release()));
    const ui = mountUpdate({ t: makeT("en"), version: "1.1.0", storage: mem(), fetchFn, now: () => 9e12 }, flagOn);
    if (!ui) throw new Error("Expected the updater to be enabled");
    await flush();
    const about = ui.about() as unknown as El;
    const status = about.all().find(e => e.attrs.role === "status");
    expect(status?.text()).toContain("Could not check");
    const retry = about.button("Try again");
    retry.focus(); retry.click();
    expect(document.activeElement).toBe(status);
    expect(status?.text()).toContain("Checking…");
    await flush();
    expect(about.all().find(e => e.attrs.role === "status")).toBe(status);
    expect(status?.text()).toContain("1.2.0 is available");
    expect(document.activeElement).toBe(about.button("Download"));
    ui.dispose();
  });
  it("About with the flag off shows the version and the manual note only, with no check button", () => {
    stubDom();
    const about = buildAbout({ t: makeT("en"), version: "1.1.0" }, null, () => "") as unknown as El;
    expect(about.text()).toContain("1.1.0");
    expect(about.all().some(e => e.tag === "button")).toBe(false);
  });
});

describe("security scan (sources)", () => {
  const files = ["../update.ts", "../update-view.ts", "../updater.ts", "../setup.ts", "../setup-view.ts"];
  it("holds no token, key, PAT or secret value, no markup injection and only the two GitHub hosts", () => {
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toMatch(/github_pat_|ghp_|gho_|sk-[A-Za-z0-9]{8}|AKIA[0-9A-Z]{8}|BEGIN [A-Z ]*PRIVATE KEY/);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      expect(src, f).not.toMatch(/Authorization|Bearer|publish\.|PUBLISH_|key_get|secure_store|localStorage\.setItem\([^)]*key/i);
      expect(src, f).not.toMatch(/console\./);
      for (const m of src.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) expect(["api.github.com", "github.com"], `${f}:${m[0]}`).toContain(m[1]);
    }
    expect(read("../setup-view.ts")).not.toMatch(/vault\.get\(/);
  });
  it("BRA-UI-11c: the engine is narrow, verification stays on, and a build without the key keeps working", () => {
    // Deliberately replaces the UI-11 "adds no update engine" lock: the engine now exists (behind the flag); these pin how.
    const conf = JSON.parse(read("../../src-tauri/tauri.conf.json"));
    expect(conf.plugins.updater.endpoints).toEqual(["https://github.com/kocakkmustafa/braavolabs-desktop/releases/latest/download/latest.json"]);
    expect(conf.plugins.updater.pubkey).toMatch(/^[A-Za-z0-9+/=]{100,}$/);
    expect(JSON.stringify(conf)).not.toMatch(/dangerousInsecureTransportProtocol|dangerousRemoteDomainIpcAccess/);
    expect(conf.bundle.createUpdaterArtifacts).toBeUndefined(); // CI builds NSIS without the signing key
    expect(conf.build.beforeBuildCommand).toBe("pnpm build");
    expect(JSON.parse(read("../../src-tauri/tauri.updater.conf.json"))).toEqual({
      bundle: { createUpdaterArtifacts: true },
      build: { beforeBuildCommand: "pnpm build --mode signed-updater" },
    });
    const caps = JSON.parse(read("../../src-tauri/capabilities/default.json")).permissions as string[];
    expect(caps).toEqual(expect.arrayContaining(["updater:allow-check", "updater:allow-download", "updater:allow-install", "process:allow-restart"]));
    expect(caps.filter(c => /^(updater|process):/.test(c))).toHaveLength(4); // no updater:default, no process:default / exit
    expect(read("../../src-tauri/Cargo.toml")).toMatch(/tauri-plugin-updater[\s\S]*tauri-plugin-process/);
    expect(read("../../src-tauri/src/lib.rs")).toContain("tauri_plugin_updater::Builder::new().build()");
    expect(read("../../src-tauri/src/lib.rs")).toContain("open_release_page,");
    expect(read("../../src/updater.ts")).not.toMatch(/downloadAndInstall|dangerous|allowDowngrades|verify\w*\s*[:=]\s*false/i);
  });
});

describe("i18n (14 languages)", () => {
  const keys = Object.keys(MESSAGES.en).filter(k => /^(setup|update|about)\./.test(k) || k === "settings.page.about");
  const src = ["../setup-view.ts", "../first-job.ts", "../setup.ts", "../update-view.ts", "../update.ts", "../ui.ts", "../settings-pages.ts"].map(read).join("\n");
  // Keys built from a state or a step id: `setup.state.${...}`, `setup.step.${...}`, `setup.perm.${id}Why`.
  const families = ["setup.state.", "setup.step.", "setup.perm."];
  it("has every key in all fourteen languages with the same placeholders, translated", () => {
    expect(keys.length).toBeGreaterThanOrEqual(60);
    const short = new Set(["setup.next", "setup.perm.microphone", "setup.state.later", "setup.step.ready", "setup.allow", "setup.back", "setup.perm.accessibility", "setup.key.provider", "about.version", "setup.fix", "setup.finish", "update.download", "settings.page.about", "setup.step.key", "update.banner.title", "update.available", "setup.sum.keyDone", "update.lastFailed", "update.later", "setup.step.permissions", "setup.state.granted", "setup.key.secret", "setup.sum.perms", "update.laterLabel", "setup.title"]);
    for (const l of LOCALES) for (const k of keys) {
      expect(MESSAGES[l][k]?.trim(), `${l}:${k}`).toBeTruthy();
      expect([...MESSAGES[l][k].matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort(), `${l}:${k}`).toEqual([...MESSAGES.en[k].matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort());
      if (l !== "en" && !short.has(k)) expect(MESSAGES[l][k], `${l}:${k}`).not.toBe(MESSAGES.en[k]);
    }
  });
  it("has no unused key and no used key that is missing", () => {
    const used = new Set([...src.matchAll(/["'`]((?:setup|update|about)\.[\w.]+)["'`]/g)].map(m => m[1]));
    const unused = keys.filter(k => k !== "settings.page.about" && !used.has(k) && !families.some(f => k.startsWith(f) && src.includes("`" + f + "${")) && !(/^setup\.perm\.\w+Why$/.test(k) && src.includes("Why`")));
    expect(unused).toEqual([]);
    expect([...used].filter(k => !keys.includes(k))).toEqual([]);
    for (const id of ["screen", "accessibility", "microphone"]) expect(keys).toContain(`setup.perm.${id}Why`);
    for (const s of ["granted", "pending", "notGranted", "later"]) expect(keys).toContain(`setup.state.${s}`);
  });
  it("never promises an automatic update, in any language; a restart is named only in the engine texts, and none promises that jobs resume", () => {
    // UI-11 banned "restart" everywhere. BRA-UI-11c makes Restart a real, user-pressed step, so that part now applies only
    // to the keys outside the engine set. "Automatic" stays banned everywhere: nothing downloads or installs without a press.
    const auto: Record<string, RegExp> = {
      en: /automatic/i, tr: /otomatik/i, "es-419": /automátic/i, "pt-BR": /automátic/i, de: /automatisch/i, fr: /automatique/i, ja: /自動/, ar: /تلقائي/,
      it: /automatic/i, ko: /자동/, id: /otomatis/i, pl: /automatyczn/i, hi: /स्वचालित/, "zh-Hans": /自动/,
    };
    const restart: Record<string, RegExp> = {
      en: /restart|relaunch/i, tr: /yeniden başlat/i, "es-419": /reinici/i, "pt-BR": /reinici/i, de: /neu starten|neustart/i,
      fr: /redémarr/i, ja: /再起動|再開/, ar: /إعادة التشغيل|إعادة تشغيل/, it: /riavvi/i, ko: /다시 시작|재시작/,
      id: /mulai ulang/i, pl: /uruchom ponownie|restart/i, hi: /रीस्टार्ट|पुनः आरंभ/, "zh-Hans": /重启|重新启动/,
    };
    const resume = /resum|pick up|continue|carry on|kaldığı yerden|devam|reanud|retom|fortsetz|reprend|続き|استئناف|riprend|이어|lanjut|wznow|जारी|继续/i;
    const engineKey = (k: string) => k.startsWith("update.eng.") || k === "about.engine";
    for (const l of LOCALES) for (const k of keys) {
      expect(MESSAGES[l][k], `${l}:${k}`).not.toMatch(auto[l]);
      if (engineKey(k)) expect(MESSAGES[l][k], `${l}:${k}`).not.toMatch(resume);
      else expect(MESSAGES[l][k], `${l}:${k}`).not.toMatch(restart[l]);
    }
    // Source lock: only the engine files may mention a restart; the manual notice and the setup flow still may not.
    for (const f of ["../update.ts", "../setup.ts", "../setup-view.ts"]) expect(read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").replace("computer.restartNote", ""), f).not.toMatch(/relaunch|restart|autoUpdate/i);
    for (const f of ["../update-view.ts", "../updater.ts"]) expect(read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""), f).not.toMatch(/autoUpdate|installAnyway|ignoreSignature/i);
    expect(MESSAGES.en["about.manual"]).toMatch(/download and install/);
  });
});

it("hands setup to the current local composer without dispatching or touching a replacement workspace", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = read("../ui.ts");
  const start = source.indexOf("onLocalChat: (model) => {");
  const handler = source.slice(start, source.indexOf("\n      },", start) + 8);
  const ctx = { applySurface: vi.fn(), pickMode: vi.fn(), ta: { focus: vi.fn() },
    workspaceDisposed: false, cfg: {}, workspaceOwner: {}, isCurrentSession: vi.fn(() => true) };
  const open = runInNewContext("({" + handler + "}).onLocalChat", ctx);
  ctx.workspaceDisposed = true; open();
  ctx.workspaceDisposed = false; ctx.isCurrentSession.mockReturnValueOnce(false); open();
  expect(ctx.pickMode).not.toHaveBeenCalled();
  expect(ctx.ta.focus).not.toHaveBeenCalled();
  open();
  expect(ctx.applySurface).toHaveBeenCalledExactlyOnceWith("chat");
  expect(ctx.pickMode).toHaveBeenCalledExactlyOnceWith("local");
  expect(ctx.ta.focus).toHaveBeenCalledOnce();
});

describe("offline starter demo", () => {
  const t = makeT("en");
  it("keeps the demo off by default", async () => {
    stubDom();
    const ui = mountSetup({ t, vault: createMemoryKeyVault(), storage: mem(), providers: ["openai"] });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.key.later")).click();
    expect(el.hasButton(t("demo.open"))).toBe(false);
    ui.dispose();
  });

  it("plays three labeled sample steps locally and discards the cursor on exit", async () => {
    stubDom();
    const storage = mem({ "bv.flags.starterDemo": "1" });
    const vault = createMemoryKeyVault(), add = vi.spyOn(vault, "add");
    const invoke = vi.fn(async () => null), onClose = vi.fn(), onLocalChat = vi.fn(), fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    let escape!: () => void;
    const ui = mountSetup({ t, vault, storage, providers: ["openai"], invoke, onClose, onLocalChat,
      contain: (_, dismiss) => { escape = dismiss; return () => {}; } });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.key.later")).click();
    const finish = el.button(t("setup.finish")), local = el.button(t("setup.localChat"));
    invoke.mockClear();
    el.button(t("demo.open")).click();
    finish.click();
    local.click();
    const old = el.button(t("setup.next"));
    for (const agent of ["Idea Scout", "Content Writer", "Editor"]) {
      expect(el.text()).toContain("Demo · Content Studio");
      expect(el.text()).toContain(t("demo.note"));
      expect(el.text()).toContain(agent);
      expect(el.hasButton(t("setup.finish"))).toBe(false);
      if (agent !== "Editor") el.button(t("setup.next")).click();
    }
    el.button(t("demo.replay")).click();
    old.click();
    expect(el.text()).toContain("Idea Scout");
    el.button(t("setup.next")).click();
    escape();
    expect(el.text()).not.toContain("Content Writer");
    el.button(t("demo.open")).click();
    expect(el.text()).toContain("Idea Scout");
    el.button(t("demo.exit")).click();
    expect(el.hasButton(t("setup.finish"))).toBe(true);
    expect([...storage.m.entries()]).toEqual([["bv.flags.starterDemo", "1"]]);
    for (const fn of [fetch, invoke, add, onClose, onLocalChat]) expect(fn).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("waits for an outstanding permission and invalidates late focus probes", async () => {
    stubDom();
    const storage = mem({ "bv.flags.starterDemo": "1" });
    const report = { supported: true, accessibility: false, screenRecording: false, apps: [], allowApps: [], session: null };
    let grant!: () => void, probe!: (value: typeof report) => void, focus!: () => void;
    vi.stubGlobal("addEventListener", (name: string, fn: () => void) => { if (name === "focus") focus = fn; });
    const query = vi.fn(async () => ({ state: "prompt" }));
    const invoke = vi.fn(async (cmd: string): Promise<unknown> => cmd === "computer_status" ? report : new Promise<void>(done => { grant = done; }));
    const ui = mountSetup({ t, invoke, vault: createMemoryKeyVault(), storage, providers: ["openai"], nav: { permissions: { query } } });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.allow")).click();
    el.button(t("setup.skipComputer")).click();
    el.button(t("setup.key.later")).click();
    expect(el.hasButton(t("demo.open"))).toBe(false);
    grant(); await flush();
    invoke.mockImplementationOnce(() => new Promise(done => { probe = done; }));
    focus();
    el.button(t("demo.open")).click();
    query.mockClear();
    invoke.mockClear();
    probe(report);
    focus(); await flush();
    expect(query).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(el.text()).toContain(t("demo.note"));
    ui.dispose();
  });

  it("rejects invalid, executable or billable examples", async () => {
    const { readStarterDemo } = await import("../starter-demo");
    const content = readStarterDemo()!;
    expect(content.version).toBe("starter-demo.v1");
    for (const change of [{ readOnly: false }, { simulated: false }, { mode: "live" }, { id: "real" }, { version: "other" }]) {
      expect(readStarterDemo({ ...content, ...change })).toBeNull();
    }
    for (const change of [{ costUsd: 1 }, { trialRunsUsed: 1 }, { steps: [] }, { steps: [{ ...content.sampleRun.steps[0], agentRole: "other" }] }]) {
      expect(readStarterDemo({ ...content, sampleRun: { ...content.sampleRun, ...change } })).toBeNull();
    }
  });
});

describe("starter demo catalog", () => {
  const t = makeT("en");
  const studio = { id: "content-studio", name: "Content Studio", demoAvailable: true };
  const market = { id: "market-research", name: "Market Research Agent", demoAvailable: true };
  const list = { templates: [studio, market, { id: "disabled", name: "Unavailable", demoAvailable: false }] };
  async function fixture(reply: (path: string) => Promise<unknown>) {
    stubDom();
    const { starterSource } = await import("../starter-demo");
    const { createHostFetch } = await import("../host-api");
    const cfg = { apiUrl: "https://example.invalid/api/v1", token: "private-test", refreshToken: "private-test" };
    const requests: Array<Record<string, unknown>> = [];
    const transport = createHostFetch(cfg.apiUrl, { invoke: async (command, args) => {
      if (command === "api_cancel") return;
      expect(command).toBe("api_request");
      const req = args!.req as Record<string, unknown>;
      requests.push(req);
      const body = await reply(String(req.path));
      return { status: body === null ? 404 : 200, headers: {}, body: JSON.stringify(body) };
    } });
    const storage = mem({ "bv.flags.starterDemo": "1" });
    const onLocalChat = vi.fn();
    const ui = mountSetup({ t, storage, providers: ["openai"], vault: createMemoryKeyVault(), demos: () => starterSource(cfg, transport), onLocalChat });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.key.later")).click();
    expect(requests).toHaveLength(0);
    el.button(t("demo.open")).click();
    await flush();
    return { ui, el, requests, storage, cfg, onLocalChat };
  }

  it("reads only the selected public example, then replays it without network or writes", async () => {
    const { readStarterDemo } = await import("../starter-demo");
    const sample = readStarterDemo()!;
    sample.company.name = "Demo · Market Research Agent";
    sample.sampleRun.brief = "Compare two fictional requests for a new workshop.";
    const { el, requests, storage, ui, onLocalChat } = await fixture(async path => path === "/starters" ? list : sample);
    expect(el.hasButton(t("demo.catalog") + " · Unavailable")).toBe(false);
    el.button(t("demo.catalog") + " · " + market.name).click(); await flush();
    expect(el.text()).toContain(sample.sampleRun.brief);
    expect(el.text()).toContain(t("demo.catalogNote"));
    expect(el.text()).not.toContain(t("demo.local"));
    el.button(t("setup.next")).click();
    el.button(t("setup.next")).click();
    el.button(t("demo.replay")).click();
    el.button(t("demo.open")).click();
    expect(el.hasButton(t("demo.catalog") + " · " + studio.name)).toBe(true);
    el.button(t("demo.exit")).click();
    expect(requests.map(req => req.path)).toEqual(["/starters", "/starters/market-research/demo"]);
    for (const req of requests) expect(req).toMatchObject({ method: "GET", auth: false, body: undefined });
    expect(onLocalChat).not.toHaveBeenCalled();
    expect(isSetupDone(storage)).toBe(false);
    ui.dispose();
  });

  it.each(["missing", "unsafe", "duplicate", "disabled", "bidi", "multiline"])("offers an explicitly local example for %s catalog", async reason => {
    const rows = reason === "unsafe" ? [{ ...studio, id: "../clone" }] : reason === "duplicate" ? [market, market]
      : reason === "multiline" ? [{ ...studio, name: "fake\u2028title" }] : reason === "bidi" ? [{ ...studio, name: "fake\u202e" }] : [list.templates[2]];
    const { el, requests, ui } = await fixture(async () => reason === "missing" ? null : { templates: rows });
    expect(el.text()).toContain(t("demo.unavailable"));
    el.button(t("demo.local")).click();
    expect(el.text()).toContain(t("demo.local"));
    expect(el.text()).toContain("Idea Scout");
    expect(requests).toHaveLength(1);
    ui.dispose();
  });

  it.each(["missing", "mismatch", "paid", "owner"])("never substitutes or clones on %s preview", async reason => {
    const { readStarterDemo } = await import("../starter-demo");
    const sample = readStarterDemo()!;
    if (reason === "paid") Object.assign(sample.sampleRun, { costUsd: 1 });
    const { el, requests, ui, cfg } = await fixture(async path => path === "/starters" ? list : reason === "missing" ? null : sample);
    if (reason === "owner") cfg.token = "new-session";
    el.button(t("demo.catalog") + " · " + (reason === "mismatch" ? market.name : studio.name)).click(); await flush();
    expect(el.text()).toContain(t("demo.unavailable"));
    expect(el.text()).not.toContain("Idea Scout");
    expect(requests.map(req => req.path)).toEqual(reason === "owner" ? ["/starters"] :
      ["/starters", reason === "mismatch" ? "/starters/market-research/demo" : "/starters/content-studio/demo"]);
    ui.dispose();
  });

  it("never lets remote names impersonate the local example or exit button", async () => {
    const { ui, el, requests } = await fixture(async () => ({ templates: [
      { ...studio, name: t("demo.local") }, { ...market, name: t("demo.exit") },
    ] }));
    expect(el.hasButton(t("demo.catalog") + " · " + t("demo.local"))).toBe(true);
    el.button(t("demo.local")).click();
    expect(el.text()).toContain("Idea Scout");
    el.button(t("demo.exit")).click();
    expect(requests).toHaveLength(1);
    ui.dispose();
  });

  it("discards a response after leaving the demo", async () => {
    let resolve!: (value: unknown) => void;
    const { ui, el } = await fixture(async () => new Promise(done => { resolve = done; }));
    el.button(t("demo.exit")).click();
    resolve(list); await flush();
    expect(el.hasButton(t("setup.finish"))).toBe(true);
    expect(el.hasButton(t("demo.catalog") + " · " + market.name)).toBe(false);
    ui.dispose();
  });
});

describe("optional installed model assessment during setup", () => {
  const t = makeT("en");
  const check = t("models.check") + " · Ollama";
  const draft = (model: string) => t("setup.draft", { model });
  const reply = (data: unknown) => ({ ok: true, json: async () => data });
  async function start(flag = "1", memory: unknown = 4 * 2 ** 30, source = "0") {
    stubDom();
    let active = true;
    const storage = mem({ "bv.flags.localModels": flag, "bv.flags.starterDemo": "1", "bv.flags.runCostSource": source });
    const onLocalChat = vi.fn();
    const invoke = vi.fn(async (cmd: string) => cmd === "model_free_bytes" ? memory : null);
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/tags")) return reply({ models: [
        { name: "big:v1", size: 2 ** 33 }, { name: "tiny:v1", size: 123 },
        { name: "embed:v1", size: 100 }, { name: "missing:v1" }, { name: "remote:cloud", size: 1 },
      ] });
      return reply({ capabilities: JSON.parse(String(init.body)).model === "embed:v1" ? ["tools"] : ["completion", "tools"] });
    });
    vi.stubGlobal("fetch", transport);
    const ui = mountSetup({ t, vault: createMemoryKeyVault(), invoke, storage, onLocalChat,
      providers: ["openai"], current: () => active });
    await ui.ready;
    const el = ui.element as unknown as El;
    el.button(t("setup.key.later")).click();
    return { ui, el, storage, onLocalChat, transport, invoke, expire: () => { active = false; } };
  }
  const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };

  it("keeps the source notice local to ready and model choices without fetching a server run", async () => {
    const { ui, el, transport, onLocalChat } = await start("1", undefined, "1");
    expect(el.text()).toContain(t("setup.localSource"));
    el.button(t("demo.open")).click();
    expect(el.text()).not.toContain(t("setup.localSource"));
    el.button(t("demo.exit")).click();
    expect(transport).not.toHaveBeenCalled();
    el.button(check).click(); await settle();
    expect(el.text()).toContain(t("setup.localSource"));
    expect(el.hasButton(draft("tiny:v1"))).toBe(true);
    expect(el.text()).not.toContain(t("inbox.cost.tenant"));
    expect(transport.mock.calls.map(([url]) => url)).toEqual(["tags", "show", "show", "show", "show"]
      .map(path => "http://localhost:11434/api/" + path));
    expect(onLocalChat).not.toHaveBeenCalled();
    ui.dispose();
  });

  it.each(["local", "external", "disabled", "unreadable", "no-chat"])("keeps saved keys separate from %s draft evidence", async kind => {
    stubDom();
    const vault = createMemoryKeyVault();
    await vault.add("openai", "synthetic-value");
    const storage = mem({ "bv.flags.runCostSource": kind === "disabled" ? "0" : "1" });
    if (kind === "unreadable") storage.getItem = () => { throw Error("blocked"); };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const host = kind === "external"
      ? vi.spyOn(await import("../local"), "resolveOllamaHost").mockReturnValue("https://example.invalid")
      : undefined;
    try {
      const ui = mountSetup({ t, vault, storage, providers: ["openai"],
        onLocalChat: kind === "no-chat" ? undefined : vi.fn() });
      await ui.ready;
      const text = (ui.element as unknown as El).text();
      expect(text.includes(t("setup.localSource"))).toBe(kind === "local");
      for (const label of ["synthetic-value", "example.invalid", t("inbox.cost.tenant"),
        t("inbox.cost.default"), t("inbox.cost.fallback")]) expect(text).not.toContain(label);
      expect(fetch).not.toHaveBeenCalled();
      ui.dispose();
    } finally { host?.mockRestore(); }
  });

  it("uses only explicit loopback metadata and opens the chosen local draft after exiting demo", async () => {
    const { el, storage, transport, onLocalChat } = await start();
    el.button(t("demo.open")).click();
    expect(el.hasButton(check)).toBe(false);
    el.button(t("demo.exit")).click();
    expect(transport).not.toHaveBeenCalled();
    el.button(check).click(); await settle();
    expect(transport.mock.calls.map(([url]) => url)).toEqual(["tags", "show", "show", "show", "show"]
      .map(path => "http://localhost:11434/api/" + path));
    for (const key of ["models.advisory", "models.tools.declared", "setup.estimated", "models.fit.unknown",
      "models.fit.no-completion", "models.fit.insufficient"]) expect(el.text()).toContain(t(key));
    for (const name of ["embed:v1", "missing:v1", "big:v1"]) expect(el.hasButton(draft(name))).toBe(false);
    expect(isSetupDone(storage)).toBe(false);
    expect(onLocalChat).not.toHaveBeenCalled();
    const button = el.button(draft("tiny:v1"));
    button.click(); button.click();
    expect(onLocalChat).toHaveBeenCalledExactlyOnceWith("tiny:v1");
    expect(isSetupDone(storage)).toBe(true);
  });

  it("shows a run result only beside the model whose digest was run", async () => {
    const digest = "a".repeat(64);
    table.push({ model: "tiny:v1", digest, runtime: "0.0.0", testedOn: "2027-01-01", result: "failed" },
      { model: "big:v1", digest: "b".repeat(64), runtime: "0.0.0", testedOn: "2027-01-01", result: "passed" });
    try {
      const { ui, el, transport } = await start();
      const answer = transport.getMockImplementation()!;
      transport.mockImplementation(async (url: string, init: RequestInit) => url.endsWith("/tags")
        ? reply({ models: [{ name: "tiny:v1", size: 123, digest }, { name: "big:v1", size: 2 ** 33, digest }] })
        : answer(url, init));
      el.button(check).click(); await settle();
      expect(el.text().split(t("models.toolCalls.failed"))).toHaveLength(2);
      expect(el.text()).not.toContain(t("models.toolCalls.passed"));
      ui.dispose();
    } finally { table.length = 0; }
  });

  it("leaves ordinary local chat available with the flag off", async () => {
    const { ui, el, transport } = await start("0");
    expect(el.hasButton(check)).toBe(false);
    expect(el.hasButton(t("setup.localChat"))).toBe(true);
    expect(transport).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("does not suggest models without memory evidence and handles an unreachable inventory", async () => {
    const { ui, el, transport } = await start("1", null);
    el.button(check).click(); await settle();
    expect(el.text()).toContain(t("models.fit.unknown"));
    expect(el.hasButton(draft("tiny:v1"))).toBe(false);
    el.button(t("setup.back")).click();
    transport.mockRejectedValueOnce(Error("private"));
    el.button(check).click(); await settle();
    expect(el.text()).not.toContain("private");
    expect(el.text()).toContain(t("chat.localUnreachable", { host: "http://localhost:11434" }));
    ui.dispose();
  });

  it.each(["stop", "back", "dispose", "session"])("rejects stale choices after %s", async reason => {
    const { ui, el, storage, expire, onLocalChat } = await start();
    el.button(check).click(); await settle();
    const old = el.button(draft("tiny:v1"));
    if (reason === "stop") ui.cancelModels();
    if (reason === "back") el.button(t("setup.back")).click();
    if (reason === "dispose") ui.dispose();
    if (reason === "session") expire();
    old.click();
    expect(isSetupDone(storage)).toBe(false);
    expect(onLocalChat).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("aborts pending inventory before returning to demo", async () => {
    const { ui, el, transport, invoke } = await start();
    transport.mockImplementationOnce(() => new Promise(() => {}));
    el.button(check).click(); await flush();
    ui.cancelModels();
    expect(transport.mock.calls[0][1].signal?.aborted).toBe(true);
    el.button(t("demo.open")).click(); await settle();
    expect(el.text()).toContain(t("demo.note"));
    expect(invoke).not.toHaveBeenCalledWith("model_free_bytes");
    ui.dispose();
  });
});
