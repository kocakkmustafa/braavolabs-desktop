/** SOH-06: a run keeps something only after a person said yes, here as on the web. The server is made up; no live service. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { firstJob } from "../first-job";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { invalidateSession } from "../client";
import type { Config } from "../config";
import { openMemoryAsk, type MemoryAskDeps } from "../memory-ask";
import { ASKS, MEMORY_ASK_FLAG_KEY, answerConsent, memoryAskOn, parseConsent, parseMemoryAsks, readConsent, runMemoryState } from "../memory-consent";
import { mountPlaybooks } from "../playbooks-view";
import { mountRunStart } from "../run-start";
import { mountSetup } from "../setup-view";
import { Element, installScreen, type Screen } from "./fixtures/journey-screen";

const t = makeT("en");
const QUIET = 1_000;
const NOW = 1_800_000_000_000;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FACT = { origin: "store_memory", type: "SEMANTIC" }, PROFILE = { origin: "generate_icp", type: "SEMANTIC" };
const HELD_BACK = { id: "t1", toolName: "store_memory", status: "FAILED", error: "Memory capture requires current consent" };
type Reply = { status: number; body: unknown };

/** The three routes as the server answers them: one decision after the other, each bound to the one before. */
function memoryServer() {
  const s = {
    run: { id: "r1", companyId: "c1", status: "RUNNING", steps: [] as unknown[] } as Record<string, any>,
    options: { version: "memory-options.v1", companyId: "c1", read: false, review: false, edit: false, recovery: false, capture: true, asks: [FACT, PROFILE] } as Record<string, any>,
    calls: [] as { method: string; path: string; body: any }[],
    states: new Map<string, { state: string; revision: string | null; expiresAtMs: number }>(),
    /** Answers the next request to this path instead of the server; a promise holds it open. */
    instead: new Map<string, (() => Reply | Promise<Reply>)[]>(),
    other: (_method: string, _path: string, _body: any): Reply => ({ status: 404, body: { error: "Not found" } }),
    last: 0,
    set(ask: { origin: string; type: string }, state: string, expiresAtMs = 0) { s.states.set(`${ask.origin},${ask.type}`, { state, revision: uuid(++s.last), expiresAtMs }); },
    once(path: string, ...answers: (() => Reply | Promise<Reply>)[]) { s.instead.set(path, [...s.instead.get(path) ?? [], ...answers]); },
    route(method: string, path: string, body: any): Reply {
      const [at] = path.split("?");
      if (at === `/runs/${s.run.id}` || at === "/runs/r1") return { status: 200, body: s.run };
      if (at === "/memory/options") return { status: 200, body: s.options };
      if (at !== "/memory/capture-consent") return s.other(method, path, body);
      const key = `${body.origin},${body.type}`, now = s.states.get(key) ?? { state: "NONE", revision: null, expiresAtMs: 0 };
      if (body.action !== "STATUS") {
        if (body.revision !== now.revision || body.confirmed !== true) return { status: 409, body: { error: "Capture decision changed" } };
        s.set(body, body.action, body.action === "ACCEPT" ? Date.now() + 300_000 : 0);
      }
      return { status: 200, body: { version: "memory-capture.v1", ...(s.states.get(key) ?? now) } };
    },
    fetchImpl: async (url: string, init: any = {}) => {
      const u = new URL(url);
      const path = u.pathname.replace("/api/v1", "") + u.search;
      const body = init.body ? JSON.parse(init.body) : undefined;
      s.calls.push({ method: init.method ?? "GET", path, body });
      const instead = s.instead.get(path.split("?")[0]!)?.shift();
      const r = instead ? await instead() : s.route(init.method ?? "GET", path, body);
      return { status: r.status, ok: r.status < 400, statusText: "", headers: new Headers(), json: async () => structuredClone(r.body) };
    },
    writes: () => s.calls.filter(c => c.path === "/memory/capture-consent" && c.body.action !== "STATUS").map(c => c.body),
    memory: () => s.calls.filter(c => c.path.startsWith("/memory")),
  };
  return s;
}

let screen: Screen;
let watched: { what: Element; run: () => void }[];
const changed = (what: Element) => { for (const w of watched) if (w.what === what) w.run(); };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  screen = installScreen();
  watched = [];
  vi.stubGlobal("ResizeObserver", class { constructor(private run: () => void) {} observe(what: Element) { watched.push({ what, run: this.run }); } disconnect() {} });
  screen.localStorage.setItem(MEMORY_ASK_FLAG_KEY, "1");
  // As in a browser: what is taken out of the page loses the keyboard, also when it is put back.
  const remove = Element.prototype.removeChild;
  vi.spyOn(Element.prototype, "removeChild").mockImplementation(function (this: Element, node) {
    if (node instanceof Element && node.contains(document.activeElement)) (document as { activeElement: unknown }).activeElement = document.body;
    return remove.call(this, node);
  });
  (Element.prototype as any).compareDocumentPosition = function (this: Element, other: Element) {
    const all = screen.body.descendants();
    return all.includes(other) && all.indexOf(other) > all.indexOf(this) ? 4 : 2;
  };
});
afterEach(() => { vi.restoreAllMocks(); disposeActiveInbox(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const flush = () => vi.advanceTimersByTimeAsync(0);
const config = (): Config => ({ apiUrl: "https://example.invalid/api/v1", token: "t" });
async function asked(s = memoryServer(), over: Partial<MemoryAskDeps> = {}) {
  const cfg = config(), leave = vi.fn();
  const ask = openMemoryAsk({ t, cfg, fetchImpl: s.fetchImpl, runId: "r1", leave, ...over })!;
  screen.root.append(ask.element as never);
  await flush();
  /** A person who has read the button. */
  const press = async (name: string) => { await vi.advanceTimersByTimeAsync(QUIET); screen.click(name); await flush(); };
  const alerts = () => screen.all("[role=alert]").map(n => n.textContent).filter(Boolean);
  return { s, cfg, ask, leave, press, alerts, shown: () => screen.all(".memory-ask").length > 0 };
}
/** A press of the pointer as a browser sends it: the page sees it first and may hold it back. */
async function point(button: Element, detail = 1) {
  let held = false;
  const event = { type: "click", target: button, isTrusted: true, detail, preventDefault() {}, stopImmediatePropagation() { held = true; } };
  (document as unknown as { run(e: object): void }).run(event);
  if (!held) button.run(event);
  await flush();
  return !held;
}
const ALLOW = "Allow once A fact", BACK = "Take back A fact";

it("makes nothing and sends nothing without the flag", async () => {
  screen.localStorage.removeItem(MEMORY_ASK_FLAG_KEY);
  const s = memoryServer();
  expect(openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1" })).toBeNull();
  await flush();
  expect(s.calls).toEqual([]);
  for (const value of ["0", "true", " 1"]) expect(memoryAskOn({ getItem: () => value })).toBe(false);
  expect(memoryAskOn({ getItem: () => { throw new Error("blocked"); } })).toBe(false);
  vi.stubEnv("VITE_BRAAVO_MEMORY_ASK", "1");
  expect(memoryAskOn()).toBe(true);
});

it("without a yes it only looks, and a scripted click is no yes", async () => {
  const { s, shown } = await asked();
  expect(shown()).toBe(true);
  expect(screen.text()).toContain("Without your yes, nothing is kept.");
  expect(screen.all(".memory-ask li")).toHaveLength(2);
  const button = screen.button(ALLOW);
  for (const listener of [{ isTrusted: false }, {}]) button.run({ type: "click", ...listener });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(s.writes()).toEqual([]);
  expect(s.calls.map(c => `${c.method} ${c.path}`).slice(0, 2)).toEqual(["GET /runs/r1", "GET /memory/options?companyId=c1&runId=r1"]);
});

it("a yes is for one question of this run; taking it back is bound to it", async () => {
  const { s, press } = await asked();
  await press(ALLOW);
  const scope = { version: "memory-capture.v1", companyId: "c1", runId: "r1", origin: "store_memory", type: "SEMANTIC", confirmed: true };
  expect(s.writes()).toEqual([{ ...scope, action: "ACCEPT", revision: null }]);
  expect(screen.text()).toContain("Allowed until");
  expect((document.activeElement as unknown as Element).getAttribute("aria-label")).toBe(BACK); // the keyboard stays on it
  await press(BACK);
  expect(s.writes()[1]).toEqual({ ...scope, action: "REVOKE", revision: uuid(1) });
  expect(screen.text()).not.toContain("Allowed until");
  screen.button(ALLOW);
  expect(s.states.has("generate_icp,SEMANTIC")).toBe(false);
});

it.each([
  ["an older server without the route", (s: ReturnType<typeof memoryServer>) => s.once("/memory/options", () => ({ status: 404, body: { error: "Memory item not found" } }))],
  ["a server that asks nobody", (s: ReturnType<typeof memoryServer>) => { s.options.capture = false; }],
  ["another version of the answer", (s: ReturnType<typeof memoryServer>) => { s.options.version = "memory-options.v2"; }],
  ["the answer for another company", (s: ReturnType<typeof memoryServer>) => { s.options.companyId = "c2"; }],
  ["the answer for another run", (s: ReturnType<typeof memoryServer>) => { s.run.id = "r2"; }],
  ["a run without a company", (s: ReturnType<typeof memoryServer>) => { delete s.run.companyId; }],
  ["a run that is gone", (s: ReturnType<typeof memoryServer>) => s.once("/runs/r1", () => ({ status: 404, body: {} }))],
])("shows nothing and asks no more: %s", async (_what, change) => {
  const s = memoryServer();
  change(s);
  const { shown, ask } = await asked(s);
  const calls = s.calls.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(shown()).toBe(false);
  expect(ask.element.isConnected).toBe(false);
  expect(s.calls).toHaveLength(calls);
  expect(s.calls.some(c => c.path === "/memory/capture-consent")).toBe(false);
});

it("never asks about a run of another company than the one it was started in", async () => {
  const { s, shown } = await asked(memoryServer(), { companyId: "c9" });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(shown()).toBe(false);
  expect(s.memory()).toEqual([]);
  const nowhere = memoryServer();
  delete nowhere.run.companyId;
  await asked(nowhere);
  expect(nowhere.memory()).toEqual([]);
  // Nor when a later answer about the same run names another one.
  const later = await asked();
  expect(later.shown()).toBe(true);
  later.s.run.companyId = "c2";
  await vi.advanceTimersByTimeAsync(15_000);
  expect(later.shown()).toBe(false);
});

it("asks again after a silence or a fault of the server", async () => {
  const s = memoryServer();
  s.once("/memory/options", () => ({ status: 503, body: {} }), () => { throw new Error("offline"); });
  const { shown } = await asked(s);
  expect(shown()).toBe(false);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown()).toBe(false);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown()).toBe(true);
});

it("an answer that was lost on its way is told as it stands", async () => {
  const { s, press, alerts } = await asked();
  s.once("/memory/capture-consent", () => ({ status: 500, body: {} }));
  await press(ALLOW);
  expect(alerts()).toEqual([t("memoryAsk.failed")]);
  // The yes is there, only its answer is not.
  s.once("/memory/capture-consent", () => { s.set(FACT, "ACCEPT", NOW + 300_000); return { status: 500, body: {} }; });
  await press(ALLOW);
  expect(screen.text()).toContain("Allowed until");
  expect(alerts()).toEqual([]);
  // Taken back too late: it was used before.
  s.once("/memory/capture-consent", () => { s.set(FACT, "USED"); return { status: 409, body: {} }; });
  await press(BACK);
  expect(screen.text()).toContain("Used. One entry was kept.");
  expect(alerts()).toEqual([t("memoryAsk.failed")]);
  // Used at once: that yes went through.
  s.once("/memory/capture-consent", () => { s.set(FACT, "USED"); return { status: 500, body: {} }; });
  await press(ALLOW);
  expect(alerts()).toEqual([]);
});

it("an answer that says something else than the press is none", async () => {
  const { s, press, alerts } = await asked();
  s.once("/memory/capture-consent", () => ({ status: 200, body: { version: "memory-capture.v1", state: "REVOKE", revision: uuid(9), expiresAtMs: 0 } }));
  await press(ALLOW);
  expect(alerts()).toEqual([t("memoryAsk.failed")]);
  expect(screen.text()).not.toContain("Allowed until");
});

it("nobody answers before they know how it stands", async () => {
  const s = memoryServer();
  s.options.asks = [FACT];
  s.once("/memory/capture-consent", () => ({ status: 500, body: {} }));
  const { press, alerts } = await asked(s);
  expect(alerts()).toEqual([t("memoryAsk.failed")]);
  await press("Try again A fact");
  expect(s.writes()).toEqual([]);
  expect(alerts()).toEqual([]);
  screen.button(ALLOW);
});

it("a second press while an answer is on its way sends nothing, and an older look does not undo the answer", async () => {
  const s = memoryServer();
  s.options.asks = [FACT];
  s.set(FACT, "ACCEPT", NOW + 300_000);
  const { press } = await asked(s);
  // The look began before the press and ends after it.
  const old = structuredClone(s.states.get("store_memory,SEMANTIC"));
  let late = (_: Reply) => {};
  s.once("/memory/capture-consent", () => new Promise<Reply>(done => { late = done; }));
  s.run.steps = [{ toolCalls: [{ id: "t1", toolName: "store_memory", status: "RUNNING" }] }];
  await vi.advanceTimersByTimeAsync(15_000);
  screen.click(BACK);
  screen.click(BACK);
  await flush();
  expect(s.writes()).toHaveLength(1);
  screen.button(ALLOW);
  late({ status: 200, body: { version: "memory-capture.v1", ...old } });
  await flush();
  screen.button(ALLOW);
  await press(ALLOW);
  expect(s.writes().map(w => w.action)).toEqual(["REVOKE", "ACCEPT"]);
});

it("looks again when an agent has worked and when the time of a yes is over", async () => {
  const { s, press } = await asked();
  await press(ALLOW);
  s.set(FACT, "USED");
  s.run.steps = [{ toolCalls: [{ id: "t1", toolName: "store_memory", status: "COMPLETED", error: null }] }];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(screen.text()).toContain("Used. One entry was kept.");
  await press(ALLOW);
  s.set(FACT, "EXPIRED");
  await vi.advanceTimersByTimeAsync(301_000);
  expect(screen.text()).toContain("The time is over. Nothing was kept.");
});

it("says that an agent was held back", async () => {
  const { s } = await asked();
  expect(screen.text()).not.toContain(t("memoryAsk.refused"));
  s.run.steps = [{ toolCalls: [HELD_BACK] }];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(screen.text()).toContain(t("memoryAsk.refused"));
});

it("asks a failed run about its hand-over note only, and a finished one nothing", async () => {
  const { s, shown, leave } = await asked();
  screen.button(ALLOW).focus();
  s.run.status = "FAILED";
  s.options.asks = [{ origin: "handoff", type: "EPISODIC" }];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(screen.all(".memory-ask li")).toHaveLength(1);
  screen.button("Allow once The hand-over note");
  expect((document.activeElement as unknown as Element).className).toBe("memory-ask"); // its button is gone, the keyboard is not
  s.run.status = "COMPLETED";
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown()).toBe(false);
  expect(leave).toHaveBeenCalledOnce();
  const calls = s.calls.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(s.calls).toHaveLength(calls);
});

it("ends with the sign-in, the screen and its own end: no look and no answer after that", async () => {
  let alive = true;
  const cases = [
    { over: {}, end: (cfg: Config) => invalidateSession(cfg) },
    { over: { alive: () => alive }, end: () => { alive = false; } },
    { over: {}, end: (_: Config, ask: { dispose(): void }) => ask.dispose() },
  ];
  for (const { over, end } of cases) {
    const { s, cfg, ask, shown } = await asked(memoryServer(), over);
    const button = screen.button(ALLOW);
    end(cfg, ask);
    const calls = s.calls.length;
    button.click();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.calls).toHaveLength(calls);
    expect(shown()).toBe(false);
  }
});

it("a press of the pointer right after the buttons moved is no answer; the keyboard stays with its button", async () => {
  const { s, ask } = await asked();
  const button = screen.button(ALLOW);
  const pointer = async () => { button.run({ type: "click", isTrusted: true, detail: 1 }); await flush(); };
  changed(ask.element as never);
  await pointer();
  await vi.advanceTimersByTimeAsync(799);
  await pointer();
  expect(s.writes()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await pointer();
  expect(s.writes()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(QUIET);
  changed(screen.root); // something beside it grew and moved it
  await pointer();
  expect(s.writes()).toHaveLength(1);
  button.run({ type: "click", isTrusted: true, detail: 0 });
  await flush();
  expect(s.writes()).toHaveLength(2);
});

it("what stands under the question takes no press of the pointer while it comes, changes or goes", async () => {
  const s = memoryServer();
  const box = new Element("div"), above = new Element("button"), under = new Element("button"), stop = new Element("button"), outside = new Element("button");
  stop.className = "set-btn cc-stop";
  screen.root.append(above, box, under, stop);
  screen.body.append(outside);
  const ask = openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1" })!;
  box.append(ask.element as never);
  expect(await point(under)).toBe(true); // nothing has moved yet
  for (const change of [() => {}, () => changed(ask.element as never), () => { s.run.status = "COMPLETED"; }]) {
    change();
    if (s.run.status === "COMPLETED") while (screen.all(".memory-ask").length) await vi.advanceTimersByTimeAsync(100);
    expect(await point(under)).toBe(false);
    expect(await point(under, 0)).toBe(true); // the keyboard moves with its button
    for (const free of [above, stop, outside]) expect(await point(free)).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    expect(await point(under)).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await point(under)).toBe(true);
  }
  expect(box.childNodes).toEqual([]);
});

it("does not look while the window is hidden", async () => {
  const { s } = await asked();
  const calls = s.calls.length;
  (document as { hidden: boolean }).hidden = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(s.calls).toHaveLength(calls);
  (document as { hidden: boolean }).hidden = false;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(s.calls.length).toBeGreaterThan(calls);
});

it("a double press is one answer; a later one on the same button takes it back", async () => {
  const { s } = await asked();
  await vi.advanceTimersByTimeAsync(QUIET);
  const button = screen.button(ALLOW);
  for (const detail of [1, 0]) { // the pointer, then the keyboard
    s.calls.length = 0;
    const start = button.getAttribute("aria-label") === ALLOW ? "ACCEPT" : "REVOKE";
    for (const wait of [180, 180, 639, 0]) {
      button.run({ type: "click", isTrusted: true, detail });
      await vi.advanceTimersByTimeAsync(wait);
    }
    expect(s.writes().map(w => w.action)).toEqual([start]);
    await vi.advanceTimersByTimeAsync(1);
    button.run({ type: "click", isTrusted: true, detail });
    await flush();
    expect(s.writes()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(QUIET);
  }
});

it("a held key is one press, however long it is held", async () => {
  await asked();
  for (const repeat of [false, true]) {
    const preventDefault = vi.fn();
    screen.button(ALLOW).run({ type: "keydown", key: "Enter", repeat, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(repeat ? 1 : 0);
  }
});

it("a press just after a look turned the button is no new yes", async () => {
  const { s, press } = await asked();
  await press(ALLOW);
  s.set(FACT, "USED");
  s.run.steps = [{ toolCalls: [{ id: "t1", toolName: "store_memory", status: "COMPLETED", error: null }] }];
  await vi.advanceTimersByTimeAsync(14_000); // the look at the run comes 15 s after the one before
  const button = screen.button(ALLOW);
  for (const detail of [1, 0]) button.run({ type: "click", isTrusted: true, detail });
  await flush();
  expect(s.writes()).toHaveLength(1);
  await press(ALLOW);
  expect(s.writes()).toHaveLength(2);
});

it("reads only the contract", async () => {
  const options = memoryServer().options;
  expect(parseMemoryAsks({ ...options, asks: [FACT, { origin: "manual", type: "SEMANTIC" }, { origin: "handoff", type: "SEMANTIC" }, { origin: "toString", type: "" }, null, 1] }, "c1"))
    .toEqual([{ name: "store_memory_SEMANTIC", ...FACT }]);
  for (const other of [null, [], {}, "x", { ...options, capture: "true" }, { ...options, asks: undefined }]) expect(parseMemoryAsks(other, "c1")).toBeNull();
  const none = { version: "memory-capture.v1", revision: null, expiresAtMs: 0, state: "NONE" };
  expect(parseConsent(none)).toEqual({ revision: null, expiresAtMs: 0, state: "NONE" });
  for (const odd of [null, [], { ...none, version: "v2" }, { ...none, state: "MAYBE" }, { ...none, state: "ACCEPT" }, { ...none, state: "ACCEPT", revision: "1" }, { ...none, expiresAtMs: "soon" }, { ...none, more: 1 }]) {
    expect(() => parseConsent(odd)).toThrow();
  }
  const scope = { companyId: "c1", runId: "r1", ask: { name: "store_memory_SEMANTIC" as const, ...FACT } };
  const request = vi.fn(async (_: object): Promise<unknown> => ({ ...none, state: "EXPIRED", revision: uuid(1) }));
  await expect(answerConsent(request, scope, await readConsent(request, scope), true)).rejects.toThrow();
  expect(request.mock.calls[1]![0]).toMatchObject({ action: "ACCEPT", confirmed: true, revision: uuid(1) });
  expect(runMemoryState({ id: "r1", companyId: "c1", status: "RUNNING", steps: [null, { toolCalls: [HELD_BACK, 1] }, { toolCalls: "x" }] }))
    .toEqual({ companyId: "c1", runId: "r1", status: "RUNNING", mark: "RUNNING,t1:FAILED", refused: true });
  expect(runMemoryState({ steps: [{ toolCalls: [{ ...HELD_BACK, toolName: "web_search" }, { ...HELD_BACK, status: "COMPLETED" }] }] }).refused).toBe(false);
  for (const odd of [null, undefined, "x", []]) expect(runMemoryState(odd)).toMatchObject({ companyId: "", runId: "", refused: false });
});

it("has words for every question in every language", () => {
  for (const locale of LOCALES) for (const name of ASKS) expect(MESSAGES[locale][`memoryAsk.what.${name}`], `${locale} ${name}`).toBeTruthy();
});

// ── Where it is asked ────────────────────────────────────────────────────────

const quote = (pipelineId: string) => ({ quote: { version: "run-cost-quote.v1", pipelineId, status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null, enforcedBy: null, unverifiedReasons: [], quoteId: "a".repeat(64) }, consentRequired: false });

for (const on of [true, false]) {
  const flag = () => { if (!on) screen.localStorage.removeItem(MEMORY_ASK_FLAG_KEY); };

  it(`a workflow that was started here: ${on ? "asked at once, for its company" : "as before without the flag"}`, async () => {
    flag();
    const s = memoryServer();
    s.other = (_m, path) => path === "/companies" ? { status: 200, body: [{ id: "c1", name: "One", status: "ACTIVE" }] }
      : path.startsWith("/pipelines?") ? { status: 200, body: [{ id: "p1", name: "Report", companyId: "c1", steps: [{}] }] }
      : path.endsWith("/cost-quote") ? { status: 200, body: quote("p1") } : { status: 201, body: { id: "r1" } };
    let alive = true;
    const element = mountRunStart({ t, cfg: config(), fetchImpl: s.fetchImpl, alive: () => alive, lease: () => () => alive,
      gate: async () => ({ ok: true }), settle: async () => {}, ask: async () => null });
    screen.root.append(element as never);
    screen.click(t("runStart.load"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.memory()).toEqual([]);
    screen.click("Run Report");
    await flush();
    expect(screen.text()).toContain("r1");
    expect(screen.all(".memory-ask")).toHaveLength(on ? 1 : 0);
    if (!on) return expect(s.calls.some(c => c.path.startsWith("/runs/") || c.path.startsWith("/memory"))).toBe(false);
    screen.click(ALLOW);
    await flush();
    expect(s.writes()).toMatchObject([{ action: "ACCEPT", runId: "r1", companyId: "c1" }]);
    // A second start asks for its own run; the question of the first one goes.
    await vi.advanceTimersByTimeAsync(1_000);
    screen.click("Run Report");
    await flush();
    expect(screen.all(".memory-ask")).toHaveLength(1);
    // A run that comes back with another company than the chosen one is not asked about, whatever the server offers for it.
    s.run.companyId = s.options.companyId = "c2";
    s.calls.length = 0;
    await vi.advanceTimersByTimeAsync(1_000);
    screen.click("Run Report");
    await flush();
    expect(screen.text()).toContain("r1");
    expect(screen.all(".memory-ask")).toHaveLength(0);
    expect(s.memory()).toEqual([]);
    s.run.companyId = s.options.companyId = "c1";
    await vi.advanceTimersByTimeAsync(1_000);
    screen.click("Run Report");
    await flush();
    expect(screen.all(".memory-ask")).toHaveLength(1);
    alive = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(screen.all(".memory-ask")).toHaveLength(0);
  });

  it(`a playbook that was started here: ${on ? "asked under the list, until it is closed" : "as before without the flag"}`, async () => {
    flag();
    const s = memoryServer();
    s.other = (_m, path) => path.startsWith("/marketplace") ? { status: 200, body: { items: [{ id: "p1", name: "Weekly", stepCount: 1, imported: false, cap: null, refusal: null }], nextCursor: null } }
      : path.endsWith("/cost-quote") ? { status: 200, body: quote("p1") } : { status: 201, body: { id: "r1" } };
    const books = mountPlaybooks({ t, cfg: config(), fetchImpl: s.fetchImpl });
    screen.root.append(books.control as never, books.root as never);
    await books.probe();
    screen.click(t("playbook.title"));
    await flush();
    screen.click(t("playbook.start"));
    await flush();
    expect(screen.text()).toContain(t("playbook.started"));
    expect(screen.all(".memory-ask")).toHaveLength(on ? 1 : 0);
    if (!on) return expect(s.memory()).toEqual([]);
    const last = () => (books.root as unknown as Element).lastElementChild!.className;
    expect(last()).toBe("memory-ask"); // under the start buttons
    screen.click(t("playbook.title"));
    await flush();
    expect(last()).toBe("memory-ask"); // also when the list is read again
    books.close();
    const calls = s.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(screen.all(".memory-ask")).toHaveLength(0);
    expect(s.calls).toHaveLength(calls);
  });

  it(`a run looked at under "My messages": ${on ? "asked there, the keyboard stays in the question" : "as before without the flag"}`, async () => {
    flag();
    const s = memoryServer();
    let messages = (_: Reply) => {};
    s.once("/runs/r1/chat", () => new Promise<Reply>(done => { messages = done; }));
    s.other = (_m, path) => path.startsWith("/runs?") ? { status: 200, body: { runs: [{ id: "r1" }] } } : { status: 404, body: {} };
    vi.stubGlobal("fetch", s.fetchImpl);
    const inbox = mountInbox(screen.root as never, config(), t, () => {}, true);
    inbox.open();
    await flush();
    expect(s.memory()).toEqual([]);
    screen.click(t("chat.myMessages"));
    await flush();
    expect(screen.all(".memory-ask")).toHaveLength(on ? 1 : 0);
    if (on) screen.button(ALLOW).focus();
    const last = () => screen.all(".memory-ask")[0]!.nextElementSibling;
    messages({ status: 200, body: { messages: [], nextCursor: null } });
    await flush();
    expect(screen.text()).toContain(t("chat.own.empty"));
    if (!on) return expect(s.calls.map(c => c.path)).toEqual(["/runs?limit=25", "/runs/r1/chat"]);
    expect((document.activeElement as unknown as Element).getAttribute("aria-label")).toBe(ALLOW);
    expect(last()).toBeNull(); // under the messages
    screen.click(t("chat.own.close"), screen.all(".memory-ask")[0]!.parentNode!);
    const calls = s.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.calls).toHaveLength(calls);
  });
}

it("the first job of the setup names its run once the server has, and the setup asks about it until it is left", async () => {
  const id = (c: string) => "c" + c.repeat(24), planHash = "v1:" + "a".repeat(64);
  const steps = ["read", "draft", "summarize"].map(tool => ({ tool, needsApproval: false, risk: "low" }));
  const request = async (path: string) => path === "/companies" ? [{ id: id("a"), name: "One", status: "ACTIVE" }]
    : path === "/jobs/plan" ? { intent: "job", planHash, card: { risk: "low", warnings: [], approvals: [], budget: { maxUsd: 1 }, steps } }
    : path === "/jobs/start" ? { runId: id("b"), pipelineId: id("d") } : {};
  const job = firstJob(request, () => true, t);
  await job.advance("plan", () => {});
  expect(job.started()).toBeUndefined();
  await job.advance("start", () => {});
  expect(job.started()).toEqual({ runId: id("b"), companyId: id("a") });

  for (const flagName of ["bv.flags.setup", "bv.flags.runCostSource"]) screen.localStorage.setItem(flagName, "1");
  const dispose = vi.fn();
  const memoryAsk = vi.fn((_: { runId: string; companyId: string }) => ({ element: Object.assign(document.createElement("section"), { className: "memory-ask" }), dispose }));
  const setup = mountSetup({ t, vault: { list: async () => [], add: async () => {} } as never, providers: [], jobRequest: request, memoryAsk });
  screen.root.append(setup.element as never);
  await setup.ready;
  screen.click(/skip|later|next/i);
  screen.click(t("setup.jobTitle"));
  screen.click(t("setup.jobPlan"));
  await flush();
  expect(memoryAsk).not.toHaveBeenCalled();
  screen.click(t("setup.jobStart"));
  await flush();
  expect(memoryAsk).toHaveBeenCalledOnce();
  expect(memoryAsk.mock.calls[0]![0]).toMatchObject({ runId: id("b"), companyId: id("a") });
  expect(screen.all(".memory-ask")).toHaveLength(1);
  expect(screen.all(".memory-ask")[0]!.nextElementSibling).toBeNull(); // under the buttons
  expect(screen.all(".setup-card.has-question")).toHaveLength(1);
  screen.click(t("setup.back"));
  expect(screen.all(".setup-card.has-question")).toHaveLength(0);
  expect(dispose).toHaveBeenCalledOnce();
  expect(screen.all(".memory-ask")).toHaveLength(0);
});

it("the workspace gives the setup the question with its own end", () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8").replace(/\s+/g, " ");
  expect(ui).toContain("memoryAsk: (run) => openMemoryAsk({ ...run, t, cfg, save: deps.persist, alive: () => isSetupEnabled() && !workspaceDisposed && !stopsRunning && isCurrentSession(cfg, workspaceOwner) }),");
});
