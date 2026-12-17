import { afterEach, describe, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { UPDATE_DISMISSED_KEY, UPDATE_FLAG_KEY } from "../update";
import { mountUpdate } from "../update-view";
import { createUpdateEngine, downloadLinksOk, engineBannerVisible, tauriBackend, type UpdaterBackend, type UpdaterHandle } from "../updater";

const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m }; };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const GOOD_RAW = { version: "1.2.0", platforms: { "darwin-aarch64": { url: "https://github.com/kocakkmustafa/braavolabs-desktop/releases/download/v1.2.0/B.app.tar.gz", signature: "x" } } };

function handle(over: Partial<UpdaterHandle> = {}): UpdaterHandle {
  return { version: "1.2.0", rawJson: GOOD_RAW, download: async (cb) => { cb(0, 200); cb(50, 200); cb(200, 200); }, install: async () => {}, close: async () => {}, ...over };
}
function backend(h: UpdaterHandle | null | Error, restart = vi.fn(async () => {})) {
  const check = vi.fn(async () => { if (h instanceof Error) throw h; return h; });
  const b: UpdaterBackend = { check, restart };
  return { b, check, restart };
}

class El {
  textContent = ""; className = ""; disabled = false; hidden = false; type = "";
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, () => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  focus() { Object.assign(document, { activeElement: this }); }
  contains(node: El) { return this.all().includes(node); }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
  text(): string { return [this.textContent, ...this.children.map(c => c.text())].join(" "); }
  button(label: string) { const b = this.all().find(e => e.tag === "button" && e.textContent === label); if (!b) throw new Error(`no button ${label}`); return b; }
  hasButton(label: string) { return this.all().some(e => e.tag === "button" && e.textContent === label); }
  click() { return this.handlers.get("click")?.(); }
}
afterEach(() => { vi.unstubAllGlobals(); });
const stubDom = () => vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
const flagOn = { getItem: (k: string) => (k === UPDATE_FLAG_KEY ? "1" : null) };
const t = makeT("en");

describe("update engine state machine", () => {
  const asset = GOOD_RAW.platforms["darwin-aarch64"];
  it.each([
    { ...GOOD_RAW, version: "1.1.1" },
    { version: "1.2.0", url: asset.url.replace("v1.2.0", "v1.0.0") },
    { version: "1.2.0", url: asset.url.replace("B.app.tar.gz", "%2e%2e/other") },
    { version: "1.2.0", url: asset.url.replace("B.app.tar.gz", "") },
    { ...GOOD_RAW, platforms: { ...GOOD_RAW.platforms, bad: {} } },
    { ...GOOD_RAW, platforms: [asset] },
    { ...GOOD_RAW, platforms: { "windows-x86_64": { ...asset, url: asset.url.replace("B.app.tar.gz", "Braavolabs_1.1.0_x64-setup.exe") } } },
    { ...GOOD_RAW, platforms: { "linux-x86_64": { ...asset, url: asset.url.replace("B.app.tar.gz", "Braavolabs_1.1.0_amd64.AppImage") } } },
    { ...GOOD_RAW, platforms: { "windows-x86_64": asset } },
    { ...GOOD_RAW, platforms: { "linux-x86_64": asset } },
    { ...GOOD_RAW, url: asset.url },
  ])("refuses inconsistent metadata before download (#%#)", async rawJson => {
    const download = vi.fn(async () => {});
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ rawJson, download })).b, storage: mem() });
    await e.check();
    await e.download();
    expect(download).not.toHaveBeenCalled();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "check" });
  });
  it("keeps a pre-release distinct from the final version when dismissed", async () => {
    const version = "1.2.0-rc.1";
    const rawJson = { version, url: asset.url.replace("v1.2.0", "v" + version) };
    const storage = mem();
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ version, rawJson })).b, storage });
    await e.check();
    e.dismiss();
    expect(storage.getItem(UPDATE_DISMISSED_KEY)).toBe(version);
  });
  it("accepts a single matching release URL", () => {
    expect(downloadLinksOk({ version: "1.2.0", url: asset.url })).toBe(true);
  });
  it("check -> available -> downloading (with percent) -> ready -> restart", async () => {
    const { b, restart } = backend(handle());
    const install = vi.fn(async () => {});
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ install })).b, storage: mem(), now: () => 5 });
    const seen: string[] = [];
    e.subscribe(s => seen.push(`${s.phase}${s.percent !== undefined ? `:${s.percent}` : ""}`));
    await e.check();
    expect(e.state()).toMatchObject({ phase: "available", version: "1.2.0", lastCheck: 5 });
    await e.download();
    expect(seen).toEqual(["checking", "available", "downloading:null", "downloading:0", "downloading:25", "downloading:100", "ready"]);
    expect(install).not.toHaveBeenCalled(); // nothing is installed before Restart
    expect(e.state().phase).toBe("ready");
    void b; void restart;
    const r = vi.fn(async () => {});
    const e2 = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ install }), r).b, storage: mem() });
    await e2.check(); await e2.download(); await e2.restart();
    expect(install).toHaveBeenCalledTimes(1);
    expect(r).toHaveBeenCalledTimes(1);
  });
  it("does nothing out of order: no download before a check, no restart before ready", async () => {
    const install = vi.fn(async () => {});
    const { b, restart } = backend(handle({ install }));
    const e = createUpdateEngine({ current: "1.1.0", backend: b, storage: mem() });
    await e.download(); await e.restart();
    await e.check(); await e.restart();
    expect(install).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });
  it("no newer release, an older or odd version and a missing latest.json are quiet", async () => {
    for (const h of [null, handle({ version: "1.1.0" }), handle({ version: "1.0.0" }), handle({ version: "latest" })]) {
      const e = createUpdateEngine({ current: "1.1.0", backend: backend(h).b, storage: mem() });
      await e.check();
      expect(e.state().phase).toBe("current");
      expect(engineBannerVisible(e.state())).toBe(false);
    }
    // BRA-321: the real clock made this test depend on the time of day (a `lastCheck` that happens to contain "404" matched the scan
    // below). A clock whose reading contains "404" is the worst case and now part of the test, not luck.
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(new Error("404 https://github.com/x/latest.json")).b, storage: mem(), now: () => 1_404_404_404_404 });
    await e.check();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "check" });
    expect(engineBannerVisible(e.state())).toBe(false); // silent in the banner; About says "Could not check"
    // the raw message is never kept: scan what the state SAYS, not the timestamp (a number is not a message)
    const { lastCheck, ...said } = e.state();
    expect(lastCheck).toBe(1_404_404_404_404);
    expect(JSON.stringify(said)).not.toMatch(/github|404|latest\.json/);
  });
  it("refuses a release whose download link leaves the project's account", async () => {
    const raw = { platforms: { "darwin-aarch64": { url: "https://evil.example/x.tar.gz" } } };
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ rawJson: raw })).b, storage: mem() });
    await e.check();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "check" });
    expect(downloadLinksOk(GOOD_RAW)).toBe(true);
    expect(downloadLinksOk({ url: "http://github.com/kocakkmustafa/x" })).toBe(false);
    expect(downloadLinksOk({ platforms: { a: { url: "https://github.com.evil.io/kocakkmustafa/x" } } })).toBe(false);
    expect(downloadLinksOk(undefined)).toBe(false); // fail closed
    expect(downloadLinksOk("x")).toBe(false);
    expect(downloadLinksOk({ version: "1.2.0" })).toBe(false); // no link at all
    expect(downloadLinksOk({ url: "https://github.com/kocakkmustafa/other/releases/download/v1/x" })).toBe(false); // another repo of the account
    expect(downloadLinksOk({ url: "https://github.com/kocakkmustafa/braavolabs-desktop/releases/tag/v1.2.0" })).toBe(false); // not a download link
  });
  it("a failed download can be retried; a signature failure is its own state with no retry and no install", async () => {
    let n = 0;
    const install = vi.fn(async () => {});
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ install, download: async () => { if (n++ === 0) throw new Error("network https://x.example/secret-path"); } })).b, storage: mem() });
    await e.check(); await e.download();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "download", version: "1.2.0" });
    expect(JSON.stringify(e.state())).not.toMatch(/example|secret-path/);
    await e.download();
    expect(e.state().phase).toBe("ready");

    const sig = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ install, download: async () => { throw new Error("signature verification failed: key RWQ..."); } })).b, storage: mem() });
    await sig.check(); await sig.download();
    expect(sig.state()).toMatchObject({ phase: "failed", failure: "signature" });
    expect(JSON.stringify(sig.state())).not.toMatch(/RWQ|verification/);
    await sig.download(); await sig.restart(); // neither moves it on
    expect(sig.state().failure).toBe("signature");
    expect(install).not.toHaveBeenCalled();
  });
  it("a TLS or network 'verify failed' error is not a signature failure", async () => {
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ download: async () => { throw new Error("certificate verify failed"); } })).b, storage: mem() });
    await e.check(); await e.download();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "download" });
  });
  it("after a successful install, a failed restart retries only the restart", async () => {
    const install = vi.fn(async () => {});
    let n = 0;
    const r = vi.fn(async () => { if (n++ === 0) throw new Error("relaunch failed"); });
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ install }), r).b, storage: mem() });
    await e.check(); await e.download(); await e.restart();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "install" });
    await e.restart();
    expect(install).toHaveBeenCalledTimes(1);
    expect(r).toHaveBeenCalledTimes(2);
  });
  it("an install failure keeps the download and can retry the install", async () => {
    let n = 0;
    const install = vi.fn(async () => { if (n++ === 0) throw new Error("disk"); });
    const r = vi.fn(async () => {});
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle({ install }), r).b, storage: mem() });
    await e.check(); await e.download(); await e.restart();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "install" });
    expect(r).not.toHaveBeenCalled();
    await e.restart();
    expect(r).toHaveBeenCalledTimes(1);
  });
  it("Later hides the banner for that version only", async () => {
    const s = mem();
    const e = createUpdateEngine({ current: "1.1.0", backend: backend(handle()).b, storage: s });
    await e.check();
    expect(engineBannerVisible(e.state())).toBe(true);
    e.dismiss();
    expect(s.m.get(UPDATE_DISMISSED_KEY)).toBe("1.2.0");
    expect(engineBannerVisible(e.state())).toBe(false);
  });
});

describe("signed update resource lifetime", () => {
  function pending<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => { resolve = res; });
    return { promise, resolve };
  }
  const engine = (b: UpdaterBackend) => createUpdateEngine({ current: "1.1.0", backend: b, storage: mem() });

  function mockNativeIpc() {
    const calls: string[] = [];
    const closed: number[] = [];
    const invoke = async (cmd: string, args: { rid: number }) => {
      calls.push(cmd);
      if (cmd === "plugin:process|restart") throw new Error("relaunch failed");
      if (cmd === "plugin:updater|check") return { rid: 1, version: "1.2.0", rawJson: GOOD_RAW };
      if (cmd === "plugin:updater|download") return 2;
      if (cmd === "plugin:resources|close") closed.push(args.rid);
    };
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 42 });
    vi.stubGlobal("window", globalThis);
    const native = tauriBackend();
    if (!native) throw new Error("missing backend");
    return { e: engine(native), calls, closed };
  }

  it("does not dispatch a native check after disposal while loading the plugin", async () => {
    const { e, calls } = mockNativeIpc();
    const checking = e.check();
    e.dispose();
    await checking;
    expect(calls).toEqual([]);
  });

  it("does not dispatch a restart retry after disposal while loading the process plugin", async () => {
    const { e, calls } = mockNativeIpc();
    await e.check(); await e.download(); await e.restart();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "install" });
    expect(calls).toContain("plugin:process|restart");
    const retry = e.restart();
    e.dispose();
    await retry;
    expect(calls.filter(cmd => cmd === "plugin:process|restart")).toHaveLength(1);
    expect(calls.filter(cmd => cmd === "plugin:updater|install")).toHaveLength(1);
  });

  it("closes the actual plugin's downloaded bytes and update via mocked IPC on teardown", async () => {
    const { e, closed } = mockNativeIpc();
    await e.check(); await e.download();
    expect(e.state().phase).toBe("ready");
    e.dispose(); e.dispose();
    await flush();
    expect(closed).toEqual([2, 1]);
  });

  it.each([{ version: "1.0.0" }, { version: "bad" }, { rawJson: {} }])("closes a rejected check result (#%#)", async over => {
    const close = vi.fn(async () => {});
    const e = engine(backend(handle({ ...over, close })).b);
    await e.check();
    expect(close).toHaveBeenCalledOnce();
    e.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  it("releases the previous update on refresh even if close or the next check fails", async () => {
    const first = vi.fn(async () => { throw new Error("host detail"); });
    const second = vi.fn(async () => {});
    const { b, check } = backend(handle({ close: first }));
    const e = engine(b);
    await e.check();
    check.mockResolvedValueOnce(handle({ close: second }));
    await e.check();
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(e.state().phase).toBe("available");
    check.mockRejectedValueOnce(new Error("offline"));
    await e.check();
    expect(second).toHaveBeenCalledOnce();
    expect(e.state()).toMatchObject({ phase: "failed", failure: "check" });
  });

  it("closes a late check result and ignores stale actions after UI disposal", async () => {
    stubDom();
    const gate = pending<UpdaterHandle>();
    const close = vi.fn(async () => {});
    const download = vi.fn(async () => {});
    const check = vi.fn(() => gate.promise);
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: { check, restart: vi.fn() } }, flagOn);
    if (!ui?.engine) throw new Error("missing engine");
    const seen = vi.fn();
    ui.engine.subscribe(seen);
    ui.dispose();
    gate.resolve(handle({ close, download }));
    await flush();
    await ui.engine.download(); await ui.engine.check();
    expect(close).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
    expect(seen).not.toHaveBeenCalled();
    expect(ui.engine.state().phase).toBe("checking");
  });

  it.each(["checking", "downloading"])("stops dispatch if a %s listener disposes synchronously", async phase => {
    const close = vi.fn(async () => {});
    const download = vi.fn(async () => {});
    const { b, check } = backend(handle({ close, download }));
    const e = engine(b);
    if (phase === "downloading") await e.check();
    const seen = vi.fn();
    e.subscribe(() => e.dispose());
    e.subscribe(seen);
    if (phase === "checking") await e.check();
    else await e.download();
    expect(seen).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(phase === "checking" ? 0 : 1);
    expect(download).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(phase === "checking" ? 0 : 1);
  });

  it.each(["download", "install"] as const)("defers release during %s and never starts another operation after disposal", async stage => {
    const gate = pending<void>();
    const close = vi.fn(async () => {});
    const { b, restart } = backend(handle({ close, [stage]: () => gate.promise }));
    const e = engine(b);
    await e.check();
    if (stage === "install") await e.download();
    const work = stage === "install" ? e.restart() : e.download();
    const before = e.state();
    e.dispose(); e.dispose();
    expect(close).not.toHaveBeenCalled();
    gate.resolve();
    await work;
    await e.restart();
    expect(e.state()).toBe(before);
    expect(close).toHaveBeenCalledOnce();
    expect(restart).not.toHaveBeenCalled();
  });

  it("ignores late progress after failure, during retry and after success", async () => {
    const callbacks: Parameters<UpdaterHandle["download"]>[0][] = [];
    const gate = pending<void>();
    const close = vi.fn(async () => {});
    const e = engine(backend(handle({ close, download: async cb => {
      callbacks.push(cb);
      if (callbacks.length === 1) throw new Error("offline");
      await gate.promise;
    } })).b);
    await e.check(); await e.download();
    callbacks[0](1, 2);
    expect(e.state()).toMatchObject({ phase: "failed", failure: "download" });
    const retry = e.download();
    callbacks[1](1, 4);
    callbacks[0](1, 2);
    expect(e.state().percent).toBe(25);
    gate.resolve();
    await retry;
    callbacks[1](1, 4);
    expect(e.state().phase).toBe("ready");
    expect(close).not.toHaveBeenCalled();
  });

  it.each(["download", "install"] as const)("releases on terminal signature failure during %s", async stage => {
    const close = vi.fn(async () => {});
    const e = engine(backend(handle({ close, [stage]: async () => { throw new Error("bad signature"); } })).b);
    await e.check(); await e.download(); await e.restart();
    expect(e.state().failure).toBe("signature");
    expect(close).toHaveBeenCalledOnce();
  });

  it("retains the handle for an install retry, then releases it before retrying just the restart", async () => {
    const close = vi.fn(async () => {});
    const install = vi.fn(async () => {}).mockRejectedValueOnce(new Error("disk"));
    const { b, restart } = backend(handle({ install, close }));
    restart.mockRejectedValueOnce(new Error("relaunch"));
    const e = engine(b);
    await e.check(); await e.download(); await e.restart();
    expect(close).not.toHaveBeenCalled();
    await e.restart();
    expect(close).toHaveBeenCalledOnce();
    await e.restart(); e.dispose();
    expect(close).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledTimes(2);
    expect(restart).toHaveBeenCalledTimes(2);
  });
});

describe("engine banner and About", () => {
  it("keeps keyboard focus on the banner while downloading without taking it back from settings", async () => {
    stubDom();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const download: UpdaterHandle["download"] = async progress => { progress(1, 2); await gate; };
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ download })).b }, flagOn);
    if (!ui) throw new Error("Expected the updater to be enabled");
    await flush();
    const banner = ui.banner as unknown as El;
    const start = banner.button("Download");
    start.focus();
    start.click();
    expect(document.activeElement).toBe(banner);
    expect(ui.banner.tabIndex).toBe(-1);
    const settings = new El("button");
    settings.focus();
    finish(); await flush();
    expect(banner.hasButton("Restart")).toBe(true);
    expect(document.activeElement).toBe(settings);
    ui.dispose();
  });

  it("does not repaint banner announcements for chunks at the same percentage", async () => {
    stubDom();
    let report!: Parameters<UpdaterHandle["download"]>[0];
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const download: UpdaterHandle["download"] = async progress => { report = progress; await gate; };
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ download })).b }, flagOn);
    if (!ui) throw new Error("Expected the updater to be enabled");
    await flush();
    const banner = ui.banner as unknown as El;
    const paint = vi.spyOn(banner, "replaceChildren");
    banner.button("Download").click();
    report(1, null);
    expect(paint).toHaveBeenCalledTimes(1);
    report(300, 1000);
    report(309, 1000);
    expect(paint).toHaveBeenCalledTimes(2);
    expect(banner.text()).toContain("30%");
    report(310, 1000);
    expect(banner.text()).toContain("31%");
    finish(); await flush();
    expect(banner.hasButton("Restart")).toBe(true);
    ui.dispose();
  });
  it("shows the texts of each step; Download and Restart need a press; Later hides", async () => {
    stubDom();
    const install = vi.fn(async () => {});
    const r = vi.fn(async () => {});
    let release!: () => void;
    const gate = new Promise<void>(res => { release = res; });
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ install, download: async cb => { cb(10, 100); await gate; } }), r).b }, flagOn)!;
    await flush();
    const banner = ui.banner as unknown as El;
    expect(banner.hidden).toBe(false);
    expect(banner.text()).toContain("New version 1.2.0 available");
    expect(banner.text()).toContain("The signature is checked before anything is installed.");
    expect(banner.text()).not.toMatch(/resume|continue/i);
    banner.button("Download").click(); await flush();
    expect(banner.text()).toContain("Downloading 1.2.0… 10%");
    expect(banner.hasButton("Restart")).toBe(false);
    release(); await flush();
    expect(banner.text()).toContain("1.2.0 is ready to install");
    expect(install).not.toHaveBeenCalled();
    banner.button("Restart").click(); await flush();
    expect(install).toHaveBeenCalledTimes(1);
    expect(r).toHaveBeenCalledTimes(1);
  });
  it("shows a signature failure with no retry and no install-anyway; the text carries no URL or key", async () => {
    stubDom();
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ download: async () => { throw new Error("bad signature https://github.com/kocakkmustafa/x key RWQabc"); } })).b }, flagOn)!;
    await flush();
    const banner = ui.banner as unknown as El;
    banner.button("Download").click(); await flush();
    const text = banner.text();
    expect(text).toContain("The update's signature did not match");
    expect(text).toContain("It was not installed.");
    expect(text).not.toMatch(/https?:|RWQ|github/i);
    expect(banner.hasButton("Later")).toBe(true);
    expect(banner.hasButton("Try again") || banner.hasButton("Restart") || banner.hasButton("Download")).toBe(false);
    expect(text).not.toMatch(/anyway/i);
  });
  it("a missing latest.json (404) leaves the banner silent and About says it could not check", async () => {
    stubDom();
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(new Error("404")).b, formatDate: () => "TODAY" }, flagOn)!;
    await flush();
    expect((ui.banner as unknown as El).hidden).toBe(true);
    const about = ui.about() as unknown as El;
    expect(about.text()).toContain("Could not check");
    expect(about.text()).toContain("TODAY · failed");
    expect(about.text()).toContain("checks its signature before installing");
    expect(about.text()).not.toContain("does not install updates for you");
    expect(about.hasButton("Try again")).toBe(true);
  });
  it("keeps About focus through download, failure and retry until the user moves away", async () => {
    stubDom();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let attempts = 0;
    const download: UpdaterHandle["download"] = async progress => {
      if (++attempts === 1) throw new Error("offline");
      progress(30, 100);
      await gate;
    };
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ download })).b }, flagOn);
    if (!ui) throw new Error("Expected the updater to be enabled");
    await flush();
    const about = ui.about() as unknown as El;
    const status = about.all().find(e => e.attrs.role === "status");
    expect(status?.text()).toContain("1.2.0 is available");
    expect(status?.attrs["aria-atomic"]).toBe("true");
    const start = about.button("Download");
    start.focus(); start.click();
    expect(document.activeElement).toBe(status);
    expect(status?.text()).toContain("Downloading 1.2.0…");
    await flush();
    expect(status?.text()).toContain("The update could not be completed");
    const retry = about.button("Try again");
    expect(document.activeElement).toBe(retry);
    retry.click();
    expect(document.activeElement).toBe(status);
    expect(status?.text()).toContain("Downloading 1.2.0… 30%");
    const elsewhere = new El("button");
    elsewhere.focus();
    finish(); await flush();
    expect(document.activeElement).toBe(elsewhere);
    expect(about.all().find(e => e.attrs.role === "status")).toBe(status);
    expect(status?.text()).toContain("1.2.0 is ready to install");
    expect(about.hasButton("Restart")).toBe(true);
    ui.dispose();
  });
  it("retains focus on the error when a signature failure has no next action", async () => {
    stubDom();
    const download = async () => { throw new Error("bad signature"); };
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ download })).b }, flagOn);
    if (!ui) throw new Error("Expected the updater to be enabled");
    await flush();
    const about = ui.about() as unknown as El;
    const start = about.button("Download");
    start.focus(); start.click(); await flush();
    const status = about.all().find(e => e.attrs.role === "status");
    expect(status?.text()).toContain("The update's signature did not match");
    expect(document.activeElement).toBe(status);
    expect(about.all().some(e => e.tag === "button")).toBe(false);
    ui.dispose();
  });
  it("About shows each step with an action", async () => {
    stubDom();
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle()).b, formatDate: () => "TODAY" }, flagOn)!;
    await flush();
    const about = ui.about() as unknown as El;
    expect(about.text()).toContain("1.2.0 is available");
    about.button("Download").click(); await flush();
    expect(about.text()).toContain("1.2.0 is ready to install");
    expect(about.hasButton("Restart")).toBe(true);
  });
  it("renders the version only as text, never as markup", async () => {
    stubDom();
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: backend(handle({ version: "1.2.0<img onerror=1>" })).b }, flagOn)!;
    await flush();
    expect((ui.banner as unknown as El).hidden).toBe(true); // not a valid version: treated as current
  });
});

describe("signed updater builds", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("waits for Check now in About, then for Download and Restart", async () => {
    stubDom();
    vi.stubEnv("MODE", "signed-updater");
    vi.stubEnv("PROD", true);
    const download = vi.fn(async () => {});
    const install = vi.fn(async () => {});
    const { b, check, restart } = backend(handle({ download, install }));
    const fetchFn = vi.fn();
    const ui = mountUpdate({ t, version: "1.1.0", storage: mem(), backend: b, fetchFn }, mem())!;
    expect(ui).not.toBeNull();
    const about = ui.about() as unknown as El;
    await flush();
    expect(check).not.toHaveBeenCalled();
    about.button("Check now").click(); await flush();
    expect(check).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
    about.button("Download").click(); await flush();
    expect(download).toHaveBeenCalledOnce();
    expect(install).not.toHaveBeenCalled();
    about.button("Restart").click(); await flush();
    expect(install).toHaveBeenCalledOnce();
    expect(restart).toHaveBeenCalledOnce();
    expect(fetchFn).not.toHaveBeenCalled();
    ui.dispose();
  });

  it("respects explicit opt-out and needs a native backend and a production build", () => {
    stubDom();
    vi.stubEnv("MODE", "signed-updater");
    vi.stubEnv("PROD", true);
    const { b, check } = backend(handle());
    const deps = { t, version: "1.1.0", backend: b };
    for (const getItem of [() => "0", () => "true", () => { throw new Error("unreadable"); }]) {
      expect(mountUpdate(deps, { getItem })).toBeNull();
    }
    expect(mountUpdate({ ...deps, backend: null }, mem())).toBeNull();
    vi.stubEnv("PROD", false);
    expect(mountUpdate(deps, mem())).toBeNull();
    expect(check).not.toHaveBeenCalled();
  });
});

describe("flag off and no plugin: zero effect", () => {
  it("flag off: no engine, no check, no network even with a backend", async () => {
    const fetchFn = vi.fn();
    const { b, check } = backend(handle());
    expect(mountUpdate({ t, version: "1.1.0", fetchFn, backend: b }, { getItem: () => null })).toBeNull();
    await flush();
    expect(check).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("flag on in engine mode makes no GitHub API request; without a backend the manual notice is unchanged", async () => {
    stubDom();
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200, text: async () => "{}" }));
    const { b } = backend(handle());
    const withEngine = mountUpdate({ t, version: "1.1.0", fetchFn, storage: mem(), backend: b }, flagOn)!;
    await flush();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(withEngine.engine).not.toBeNull();
    const manual = mountUpdate({ t, version: "1.1.0", fetchFn, storage: mem(), backend: null, now: () => 9e12 }, flagOn)!;
    await flush();
    expect(manual.engine).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("outside Tauri there is no backend and the plugins are not loaded", () => {
    expect(tauriBackend()).toBeNull();
  });
});
