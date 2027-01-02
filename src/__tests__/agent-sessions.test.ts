import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentInventory, endLeftSessions, type SessionTerminal } from "../agent-inventory";
import { createMemoryGovernance } from "../governance";
import { makeT } from "../i18n";
import { type GateFn, MAX_RUNNING_SESSIONS, type PtySink } from "../pty";

// EKP-06: the real panel over a small page, a stand-in for the host and one for the terminal. No program is started.
class Node {
  children: (Node | string)[] = [];
  parent?: Node;
  attributes: Record<string, string> = {};
  className = ""; type = ""; value = ""; placeholder = ""; dir = ""; disabled = false; focused = 0;
  onclick?: () => unknown;
  handlers: (() => unknown)[] = [];
  constructor(readonly tag: string) {}
  get textContent(): string { return this.children.map(c => typeof c === "string" ? c : c.textContent).join(""); }
  set textContent(text: string) { this.children = text ? [text] : []; }
  append(...added: (Node | string)[]) { for (const c of added) { if (typeof c !== "string") { c.remove(); c.parent = this; } this.children.push(c); } }
  replaceChildren(...added: (Node | string)[]) { this.children = []; this.append(...added); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = undefined; }
  contains(other: Node): boolean { return this === other || this.children.some(c => typeof c !== "string" && c.contains(other)); }
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
  getAttribute(k: string) { return this.attributes[k] ?? null; }
  removeAttribute(k: string) { delete this.attributes[k]; }
  addEventListener(_: string, fn: () => unknown) { this.handlers.push(fn); }
  focus() { this.focused++; }
  click() { void this.onclick?.(); for (const fn of this.handlers) void fn(); }
  all(tag: string): Node[] { return this.children.flatMap(c => typeof c === "string" ? [] : [...(c.tag === tag ? [c] : []), ...c.all(tag)]); }
}

const t = makeT("en");
const AGENTS = [{ command: "claude", name: "writer" }, { command: "codex", name: "tester" }, { command: "gemini", name: "yazar" }];
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  vi.stubGlobal("document", { createElement: (tag: string) => new Node(tag) });
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function panel(o: { startable?: boolean; on?: boolean; gate?: GateFn; folder?: string; kill?: () => Promise<void>; spawnError?: string; terminal?: () => Promise<() => SessionTerminal>; broken?: boolean } = {}) {
  let live = true, n = 0;
  const sinks = new Map<string, PtySink>();
  const screens: { written: string; type(data: string): void; leave(): void; ended: boolean; gone: boolean }[] = [];
  const driver = {
    spawn: vi.fn(async () => o.spawnError ? { ok: false as const, error: o.spawnError } : { ok: true as const, sessionId: `s${++n}` }),
    write: vi.fn(async () => {}), resize: vi.fn(async () => {}), kill: vi.fn(o.kill ?? (async () => {})),
    attach: vi.fn((id: string, sink: PtySink) => { sinks.set(id, sink); }), dispose: vi.fn(),
  };
  const gate = vi.fn<GateFn>(o.gate ?? (async () => ({ ok: true, token: "tok" })));
  const terminal = vi.fn(o.terminal ?? (async () => () => {
    if (o.broken) throw new Error("no screen");
    const s = { written: "", type: (_: string) => {}, leave: () => {}, ended: false, gone: false };
    screens.push(s);
    return { element: new Node("div") as unknown as HTMLElement, open() {}, write: (b: Uint8Array) => { s.written += Buffer.from(b).toString(); },
      onInput: (send: (data: string) => void) => { s.type = send; }, onLeave: (fn: () => void) => { s.leave = fn; }, end() { s.ended = true; }, dispose() { s.gone = true; } };
  }));
  const host = agentInventory(t, async () => ({ agents: AGENTS, partial: false, startable: o.startable ?? true }), () => live,
    o.on === false ? undefined : { gate, driver, folder: () => o.folder ?? "/Users/me/project", terminal });
  const root = host as unknown as Node;
  root.all("button")[0].click();
  await settle();
  const named = (label: string) => root.all("button").find(b => b.attributes["aria-label"] === label);
  const press = async (label: string) => { named(label)!.click(); await settle(); };
  const messages = () => root.all("div").filter(d => d.className === "laneb-gate-err").map(d => d.textContent).join("");
  return { host, root, driver, gate, terminal, sinks, screens, named, press, messages, leavePage: () => { live = false; } };
}
const WRITER = "Start: claude --agent writer";

describe("starting a listed tool", () => {
  it("offers claude, each claude agent and codex; never gemini, and no codex agent by name", async () => {
    const p = await panel();
    expect(p.root.all("button").map(b => b.attributes["aria-label"]).filter(Boolean)).toEqual(["Start: claude", WRITER, "Start: codex"]);
    for (const { name } of AGENTS) expect(p.root.textContent).toContain(name);
    expect(p.root.textContent).toContain(t("laneB.notStartedHere", { page: t("surface.company") }));
    expect(p.root.textContent).toContain(t("laneB.signIn.ownKey", { keys: "OPENAI_API_KEY / CODEX_API_KEY" }));
  });

  it.each([["the switch is off", { on: false }], ["the host cannot", { startable: false }]])("shows names only when %s", async (_, o) => {
    const p = await panel(o);
    expect(p.root.all("button")).toHaveLength(1);
    expect(p.root.all("input")).toHaveLength(0);
    for (const { name } of AGENTS) expect(p.root.textContent).toContain(name);
    expect(p.driver.kill).not.toHaveBeenCalled();
  });

  it("asks for exactly what runs, and runs it only with the token of the yes", async () => {
    let yes = (_: { ok: true; token: string }) => {};
    const p = await panel({ gate: () => new Promise(r => { yes = r; }) });
    await p.press(WRITER);
    expect(p.gate).toHaveBeenCalledWith("pty.spawn", expect.objectContaining({ vendor: "claude", cwd: "/Users/me/project", args: ["--agent", "writer"] }));
    expect(p.driver.spawn).not.toHaveBeenCalled(); // not answered yet
    yes({ ok: true, token: "once" });
    await settle();
    expect(p.driver.spawn).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", cwd: "/Users/me/project", args: ["--agent", "writer"] }, "once");
    expect(p.named("Stop: claude --agent writer")).toBeDefined();
  });

  it("starts nothing after a no, and says so", async () => {
    const p = await panel({ gate: async () => ({ ok: false, reason: t("gov.rejectedByUser") }) });
    await p.press(WRITER);
    expect(p.driver.spawn).not.toHaveBeenCalled();
    expect(p.messages()).toBe(t("gov.rejectedByUser"));
    expect(p.screens).toHaveLength(0);
  });

  it("starts nothing while the question stands, and a second press asks nothing more", async () => {
    const p = await panel({ gate: () => new Promise(() => {}) });
    await p.press(WRITER); await p.press("Start: codex"); await p.press(WRITER);
    expect(p.gate).toHaveBeenCalledOnce();
    expect(p.driver.spawn).not.toHaveBeenCalled();
  });

  it("passes the real policy as an action that needs a yes", async () => {
    const gov = createMemoryGovernance();
    const seen: string[] = [];
    const p = await panel({ gate: async (kind, detail) => { const r = await gov.request(kind, detail); seen.push(r.decision); return { ok: false, reason: r.reason }; } });
    await p.press(WRITER); await p.press("Start: codex");
    expect(seen).toEqual(["require-approval", "require-approval"]);
  });

  it.each(["", "project", "~/project", "/Users/me/../other"])("does not ask for the folder %j", async folder => {
    const p = await panel({ folder });
    await p.press(WRITER);
    expect(p.gate).not.toHaveBeenCalled();
    expect(p.messages()).toBe(t("gov.reason.folder"));
    expect(p.root.all("input")[0].focused).toBe(1);
  });

  it("does not ask when the terminal cannot be shown", async () => {
    const p = await panel({ terminal: async () => { throw new Error("no terminal"); } });
    await p.press(WRITER);
    expect(p.gate).not.toHaveBeenCalled();
    expect(p.messages()).toContain("no terminal");
  });

  it.each([
    ["claude CLI not found on PATH or a neutral install prefix", "claude not found"],
    ["working directory is not in the allowlist", "A session cannot be opened in this folder."],
    ["something else", "something else"],
  ])("says why the host refused: %s", async (spawnError, words) => {
    const p = await panel({ spawnError });
    await p.press(WRITER);
    expect(p.messages()).toBe(words);
    expect(p.screens).toHaveLength(0);
  });

  it("says in the person's language that codex needs their own key, for the host's real words", async () => {
    const rust = readFileSync(new URL("../../src-tauri/src/pty.rs", import.meta.url), "utf8");
    const spawnError = rust.match(/Err\("(codex: subscription[\s\S]*?)"/)![1].replace(/\\\n\s*/g, "");
    const p = await panel({ spawnError });
    await p.press("Start: codex");
    expect(p.messages()).toBe(t("laneB.signIn.ownKey", { keys: "OPENAI_API_KEY / CODEX_API_KEY" }));
  });

  it("opens no more than the host allows", async () => {
    const p = await panel();
    for (let i = 0; i <= MAX_RUNNING_SESSIONS; i++) await p.press(WRITER);
    expect(p.gate).toHaveBeenCalledTimes(MAX_RUNNING_SESSIONS);
    expect(p.messages()).toBe(t("panel.err.busy"));
    p.sinks.get("s1")!.exit(0);
    await p.press(WRITER);
    expect(p.driver.spawn).toHaveBeenCalledTimes(MAX_RUNNING_SESSIONS + 1);
  });
});

describe("an open session", () => {
  it("shows what the program prints and sends what is typed", async () => {
    const p = await panel();
    await p.press(WRITER);
    p.sinks.get("s1")!.output(Buffer.from("hello"));
    expect(p.screens[0].written).toBe("hello");
    p.screens[0].type("hi\r");
    expect(p.driver.write).toHaveBeenCalledExactlyOnceWith("s1", "hi\r");
    p.screens[0].leave();
    expect(p.named("Stop: claude --agent writer")!.focused).toBe(1);
  });

  it("stops without a question, takes no more input, and closes", async () => {
    const p = await panel();
    await p.press(WRITER); await p.press("Start: codex");
    await p.press("Stop: claude --agent writer");
    expect(p.driver.kill).toHaveBeenCalledExactlyOnceWith("s1");
    expect(p.gate).toHaveBeenCalledTimes(2);
    expect(p.root.textContent).toContain(t("computer.trail.stopped"));
    expect(p.screens.map(s => s.ended)).toEqual([true, false]);
    p.screens[0].type("x");
    expect(p.driver.write).not.toHaveBeenCalled();
    await p.press("Close: claude --agent writer");
    expect(p.screens[0].gone).toBe(true);
    expect(p.named("Stop: codex")).toBeDefined();
  });

  it("says when a stop is not certain, and lets it be tried again", async () => {
    vi.useFakeTimers();
    let answer: () => Promise<void> = () => new Promise(() => {});
    const p = await panel({ kill: () => answer() });
    await p.press(WRITER);
    await p.press("Stop: claude --agent writer");
    await p.press("Stop: claude --agent writer"); // the first one is still on its way
    expect(p.driver.kill).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(p.messages()).toBe(t("kill.failedNative"));
    expect(p.screens[0].ended).toBe(false);
    answer = async () => {};
    await p.press("Stop: claude --agent writer");
    expect(p.screens[0].ended).toBe(true);
    expect(p.messages()).toBe("");
  });

  it.each([[0, "Done"], [2, "Done · 2"], [null, "Session stopped"]] as const)("tells an end by itself (%s)", async (code, words) => {
    const p = await panel();
    await p.press("Start: claude");
    p.sinks.get("s1")!.exit(code);
    expect(p.root.all("span").find(s => s.className === "laneb-badge off")!.textContent).toBe(words);
    expect(p.named("Close: claude")).toBeDefined();
  });

  it("stays when the list is read again", async () => {
    const p = await panel();
    await p.press(WRITER);
    p.root.all("button")[0].click();
    await settle();
    expect(p.named("Stop: claude --agent writer")).toBeDefined();
    expect(p.root.all("button").filter(b => b.attributes["aria-label"] === WRITER)).toHaveLength(1);
    expect(p.driver.kill).not.toHaveBeenCalled();
  });

  it("never goes on unseen: not when its screen fails, and not when the page left meanwhile", async () => {
    const broken = await panel({ broken: true });
    await broken.press(WRITER);
    expect(broken.driver.kill).toHaveBeenCalledExactlyOnceWith("s1");

    let yes = (_: { ok: true; token: string }) => {};
    const left = await panel({ gate: () => new Promise(r => { yes = r; }) });
    left.driver.kill.mockClear();
    await left.press(WRITER);
    left.leavePage(); yes({ ok: true, token: "tok" });
    await settle();
    expect(left.driver.kill).toHaveBeenCalledExactlyOnceWith("s1");

  });

  it("ends with a reload, before anything else of the new page and without a press", async () => {
    const host = vi.fn(async (_: string) => undefined as unknown);
    await endLeftSessions(host);
    expect(host).not.toHaveBeenCalled(); // nothing was open
    const p = await panel();
    await p.press(WRITER); await p.press("Start: codex");
    p.sinks.get("s1")!.exit(0);
    host.mockRejectedValueOnce(new Error("lost"));
    await endLeftSessions(host);
    await endLeftSessions(host); // the first one did not arrive
    await endLeftSessions(host);
    expect(host.mock.calls).toEqual([["invalidate_actions"], ["invalidate_actions"]]);
    p.sinks.get("s2")!.exit(0);
  });

  it("leaves nothing to end when all had ended themselves", async () => {
    const host = vi.fn(async () => undefined);
    const p = await panel();
    await p.press(WRITER);
    p.sinks.get("s1")!.exit(0);
    await endLeftSessions(host);
    expect(host).not.toHaveBeenCalled();
  });

  it("ends with a reload also while the host was still starting it, and leaves no mark after a no", async () => {
    const host = vi.fn(async () => undefined);
    const p = await panel({ gate: () => new Promise(() => {}) });
    await p.press(WRITER);
    await endLeftSessions(host);
    expect(host).toHaveBeenCalledOnce();
    const no = await panel({ gate: async () => ({ ok: false, reason: "no" }) });
    await no.press(WRITER);
    await endLeftSessions(host);
    expect(host).toHaveBeenCalledOnce();
  });

  it("is ended by the page's own start, before the sign-in is read", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(main.indexOf("await endLeftSessions(")).toBeGreaterThan(0);
    expect(main.indexOf("await endLeftSessions(")).toBeLessThan(main.indexOf("await hydrateConfig("));
  });

  it("puts the screens away with the page", async () => {
    const p = await panel();
    await p.press(WRITER);
    p.host.dispose();
    expect(p.screens[0].gone).toBe(true);
    expect(p.driver.dispose).toHaveBeenCalledOnce();
  });
});

it("is behind a switch of its own in the page, goes through the one gate and ends with the page", () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  expect(ui).toContain('localStorage.getItem("bv.flags.agentSessions") === "1"');
  expect(ui).toContain("startEnabled && listen ? {");
  expect(ui).toMatch(/gate: \(kind, detail\) => gateForToken\(deps, kind, detail, undefined, stopEpoch,/);
  expect(ui).toContain("disposeInventory?.();");
});
