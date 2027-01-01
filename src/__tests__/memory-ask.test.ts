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
import { Element, installScreen, shown as visible, type Screen } from "./fixtures/journey-screen";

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
  vi.stubGlobal("getComputedStyle", () => ({ height: "auto" }));
  vi.stubGlobal("ResizeObserver", class { constructor(private run: () => void) {} observe(what: Element) { watched.push({ what, run: this.run }); } disconnect() {} });
  screen.localStorage.setItem(MEMORY_ASK_FLAG_KEY, "1");
  // As in a browser: what is taken out of the page loses the keyboard, also when it is put back.
  const remove = Element.prototype.removeChild;
  vi.spyOn(Element.prototype, "removeChild").mockImplementation(function (this: Element, node) {
    if (node instanceof Element && node.contains(document.activeElement)) (document as { activeElement: unknown }).activeElement = document.body;
    return remove.call(this, node);
  });
});
afterEach(() => { vi.restoreAllMocks(); disposeActiveInbox(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const flush = () => vi.advanceTimersByTimeAsync(0);
const config = (): Config => ({ apiUrl: "https://example.invalid/api/v1", token: "t" });
async function asked(s = memoryServer(), over: Partial<MemoryAskDeps> = {}) {
  const cfg = config();
  const ask = openMemoryAsk({ t, cfg, fetchImpl: s.fetchImpl, runId: "r1", ...over })!;
  screen.root.append(ask.element as never);
  await flush();
  /** A person who has read the button. */
  const press = async (name: string) => { await vi.advanceTimersByTimeAsync(QUIET); screen.click(name); await flush(); };
  const alerts = () => screen.all("[role=alert]").map(n => n.textContent).filter(Boolean);
  /** What the box still offers: a question, only its last line, or it is not there. */
  const shown = () => !screen.all(".memory-ask").length ? "nothing" : screen.all(".memory-ask li").length ? "question" : screen.text().includes(OVER) ? "over" : "empty";
  return { s, cfg, ask, press, alerts, shown };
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
const OVER = t("memoryAsk.over");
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
  expect(shown()).toBe("question");
  expect(screen.text()).toContain("Nothing is saved unless you allow it.");
  expect(screen.text()).not.toContain(OVER);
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
  expect(shown()).toBe("nothing");
  expect(ask.element.isConnected).toBe(false);
  expect(s.calls).toHaveLength(calls);
  expect(s.calls.some(c => c.path === "/memory/capture-consent")).toBe(false);
});

it("never asks about a run of another company than the one it was started in", async () => {
  const { s, shown } = await asked(memoryServer(), { companyId: "c9" });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(shown()).toBe("nothing");
  expect(s.memory()).toEqual([]);
  const nowhere = memoryServer();
  delete nowhere.run.companyId;
  await asked(nowhere);
  expect(nowhere.memory()).toEqual([]);
  // Nor when a later answer about the same run names another one.
  const later = await asked();
  expect(later.shown()).toBe("question");
  later.s.run.companyId = "c2";
  await vi.advanceTimersByTimeAsync(15_000);
  expect(later.shown()).toBe("over");
});

it("asks again after a silence or a fault of the server", async () => {
  const s = memoryServer();
  s.once("/memory/options", () => ({ status: 503, body: {} }), () => { throw new Error("offline"); });
  const { shown } = await asked(s);
  expect(shown()).toBe("nothing");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown()).toBe("nothing");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown()).toBe("question");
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
  expect(screen.text()).toContain("Used. One entry was saved.");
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
  expect(screen.text()).toContain("Used. One entry was saved.");
  await press(ALLOW);
  s.set(FACT, "EXPIRED");
  await vi.advanceTimersByTimeAsync(301_000);
  expect(screen.text()).toContain("Time ran out. Nothing was saved.");
});

it("a run that asks nothing for a while says so, looks seldom and can ask again", async () => {
  const { s, shown } = await asked();
  s.run.status = "FAILED";
  s.run.steps = [{ toolCalls: [HELD_BACK] }];
  const asks = s.options.asks;
  s.options.asks = [];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown()).toBe("over");
  expect(screen.text()).not.toContain(t("memoryAsk.refused"));
  const line = screen.all(".memory-ask [role=status]")[0]!.childNodes[0];
  await vi.advanceTimersByTimeAsync(60_000);
  expect(screen.all(".memory-ask [role=status]")[0]!.childNodes[0]).toBe(line); // read aloud once
  s.run.status = "RUNNING";
  s.options.asks = asks;
  await vi.advanceTimersByTimeAsync(59_000);
  expect(shown()).toBe("over");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(shown()).toBe("question");
  expect(screen.text()).not.toContain(OVER);
});

it("says that an agent was held back", async () => {
  const { s } = await asked();
  expect(screen.text()).not.toContain(t("memoryAsk.refused"));
  s.run.steps = [{ toolCalls: [HELD_BACK] }];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(screen.text()).toContain(t("memoryAsk.refused"));
});

it("asks a failed run about its hand-over note only, and a finished one nothing", async () => {
  const { s, shown } = await asked();
  screen.button(ALLOW).focus();
  s.run.status = "FAILED";
  s.options.asks = [{ origin: "handoff", type: "EPISODIC" }];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(screen.all(".memory-ask li")).toHaveLength(1);
  screen.button("Allow once The handoff note");
  expect((document.activeElement as unknown as Element).className).toBe("memory-ask"); // its button is gone, the keyboard is not
  s.run.status = "COMPLETED";
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown()).toBe("over");
  expect((document.activeElement as unknown as Element).className).toBe("memory-ask");
  expect(screen.all(".memory-ask [role=status]").map(n => n.textContent)).toEqual([OVER]);
  expect(screen.text()).not.toContain("Without your yes");
  const calls = s.calls.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(s.calls).toHaveLength(calls);
});

it("a cancelled run is over as well", async () => {
  const { s, shown } = await asked();
  s.run.status = "CANCELLED";
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown()).toBe("over");
});

it("ends with the sign-in, the screen and its own end: no look and no answer after that", async () => {
  let alive = true;
  const cases = [
    { over: {}, end: (cfg: Config) => invalidateSession(cfg), left: "over" },
    { over: { alive: () => alive }, end: () => { alive = false; }, left: "over" },
    { over: {}, end: (_: Config, ask: { dispose(): void }) => ask.dispose(), left: "nothing" },
  ];
  for (const { over, end, left } of cases) {
    const { s, cfg, ask, shown } = await asked(memoryServer(), over);
    const button = screen.button(ALLOW);
    end(cfg, ask);
    const calls = s.calls.length;
    button.click();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.calls).toHaveLength(calls);
    expect(shown()).toBe(left);
    ask.dispose();
    expect(shown()).toBe("nothing");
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

/** A page of one column in a window of 300: every line of text is 20 high; the browser takes a scroll position back that is too far. */
function page() {
  const pane = new Element("div"), starts = new Element("div"), place = new Element("div"), under = new Element("button");
  under.textContent = "Pause";
  for (let n = 0; n < 40; n++) starts.append(Object.assign(new Element("button"), { textContent: `Start ${n}` }));
  pane.append(starts, place, under);
  screen.root.append(pane);
  const height = (node: Element): number => {
    if (node.hidden) return 0;
    const inner = node.children.length ? node.children.reduce((sum, child) => sum + height(child), 0) : node.textContent ? 20 : 0;
    return Math.max(inner, Number.parseInt(node.style.minHeight ?? "0", 10) || 0);
  };
  vi.stubGlobal("getComputedStyle", (n: Element) => ({ height: visible(n) ? `${height(n)}px` : "auto" }));
  const before = new Map<Element, number>();
  let at = 0;
  return {
    place,
    height: () => height(pane),
    scroll: (to: number) => { at = Math.min(to, height(pane) - 300); },
    end: () => height(pane) - 300,
    /** What a browser does before it paints: sizes are measured and told, then the scroll position is held inside the page. */
    paint() {
      for (const what of new Set(watched.map(w => w.what))) {
        const now = visible(what) ? height(what) : 0, old = before.get(what) ?? 0;
        before.set(what, now);
        if (now !== old) changed(what);
      }
      at = Math.max(0, Math.min(at, height(pane) - 300));
    },
    /** Where the start buttons stand in the window. */
    top: () => -at,
  };
}

it.each([["the top", 0], ["the middle", 0.5], ["the end", 1]])("scrolled to %s, no start button moves when the question comes, changes, ends or goes over to a new run", async (_where, part) => {
  const s = memoryServer(), p = page();
  let ask = openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1" })!;
  p.place.append(ask.element as never);
  /** From picture to picture: nothing the page does by itself moves a start button. */
  const still = async (ms: number) => {
    const top = p.top(), height = p.height();
    for (let past = 0; past <= ms; past += 250) {
      await vi.advanceTimersByTimeAsync(past ? 250 : 0);
      p.paint();
      expect(p.top()).toBe(top);
      expect(p.height()).toBeGreaterThanOrEqual(height);
    }
  };
  p.scroll(p.end() * part);
  await still(0); // it comes
  expect(screen.all(".memory-ask li")).toHaveLength(2);
  p.scroll(p.end() * part);
  s.run.steps = [{ toolCalls: [HELD_BACK] }];
  await still(15_000); // it says more
  p.scroll(p.end() * part);
  s.run.status = "FAILED";
  s.options.asks = [{ origin: "handoff", type: "EPISODIC" }];
  await still(15_000); // it asks less
  expect(screen.all(".memory-ask li")).toHaveLength(1);
  s.run.status = "COMPLETED";
  await still(60_000); // it ends
  expect(screen.text()).toContain(OVER);

  // A new start: the new question stands in the place of the old one from the first moment.
  s.run = { id: "r1", companyId: "c1", status: "RUNNING", steps: [] };
  s.options.asks = [FACT];
  const old = ask, top = p.top();
  ask = openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1", instead: old })!;
  p.place.append(ask.element as never);
  p.paint();
  expect(p.top()).toBe(top);
  expect(old.element.isConnected).toBe(false);
  expect(screen.text()).not.toContain(OVER); // not known yet
  await still(0);
  screen.button(ALLOW);
  // Also when the server asks nothing about the new run.
  s.options.capture = false;
  ask = openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1", instead: ask })!;
  p.place.append(ask.element as never);
  await still(1_000);
  expect(screen.all(".memory-ask")).toHaveLength(1);
  expect(screen.text()).toContain(OVER);
});

it("keeps its height also while another page is looked at", async () => {
  const s = memoryServer(), p = page();
  p.place.append(openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1" })!.element as never);
  await flush();
  p.paint();
  const height = p.height();
  p.place.hidden = true;
  p.paint();
  s.run.status = "COMPLETED";
  await vi.advanceTimersByTimeAsync(15_000);
  p.place.hidden = false;
  p.paint();
  expect(screen.text()).toContain(OVER);
  expect(p.height()).toBe(height);
});

it("the box counts all of its height, and a hidden one has none", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.memory-ask \{ display: flow-root; box-sizing: border-box;/);
  expect(css).toMatch(/\.memory-ask\[hidden\], \.memory-ask li\[hidden\] \{ display: none; \}/);
});

it("the question before is ended also where the flag was taken away", async () => {
  const { ask } = await asked();
  screen.localStorage.removeItem(MEMORY_ASK_FLAG_KEY);
  expect(openMemoryAsk({ t, cfg: config(), runId: "r2", instead: ask })).toBeNull();
  expect(ask.element.isConnected).toBe(false);
});

it("what stands above or under the question takes no press of the pointer while it comes, changes or goes", async () => {
  const s = memoryServer();
  const box = new Element("div"), above = new Element("button"), under = new Element("button"), stop = new Element("button"), outside = new Element("button");
  stop.className = "set-btn cc-stop";
  screen.root.append(above, box, under, stop);
  screen.body.append(outside);
  const ask = openMemoryAsk({ t, cfg: config(), fetchImpl: s.fetchImpl, runId: "r1" })!;
  box.append(ask.element as never);
  expect(await Promise.all([above, under].map(b => point(b)))).toEqual([true, true]); // nothing has moved yet
  const over = async () => { s.run.status = "COMPLETED"; while (!screen.text().includes(OVER)) await vi.advanceTimersByTimeAsync(100); };
  for (const change of [() => {}, () => changed(ask.element as never), over, () => ask.dispose()]) {
    await change();
    for (const held of [above, under]) {
      expect(await point(held)).toBe(false);
      expect(await point(held, 0)).toBe(true); // the keyboard moves with its button
    }
    for (const free of [stop, outside]) expect(await point(free)).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    for (const held of [above, under]) expect(await point(held)).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    for (const free of [above, under]) expect(await point(free)).toBe(true);
  }
  expect(box.childNodes).toEqual([]);
});

it("a press right after a line inside the box moved the questions is no answer", async () => {
  const { s, ask } = await asked();
  s.run.steps = [{ toolCalls: [HELD_BACK] }];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await point(screen.button(ALLOW))).toBe(true);
  expect(s.writes()).toEqual([]);
  await vi.advanceTimersByTimeAsync(QUIET);
  changed(ask.element.lastElementChild as never); // a question above it grew; the box did not
  await point(screen.button(ALLOW));
  expect(s.writes()).toEqual([]);
  await vi.advanceTimersByTimeAsync(QUIET);
  await point(screen.button(ALLOW));
  expect(s.writes()).toHaveLength(1);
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
    expect(screen.all(".memory-ask li")).toHaveLength(0);
    expect(screen.text()).toContain(OVER);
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
    if (!on) return expect([s.memory(), screen.all(".playbook-line")]).toEqual([[], []]);
    const last = () => (books.root as unknown as Element).lastElementChild!.className;
    expect(last()).toBe("memory-ask"); // under the start buttons
    screen.click(t("playbook.title"));
    await flush();
    expect(last()).toBe("memory-ask"); // also when the list is read again
    screen.click(t("playbook.start"));
    await flush();
    expect(screen.all(".memory-ask")).toHaveLength(1); // the newest run takes the place of the one before
    // Closed while a start is on its way: the run is told at the next opening, nothing is asked about it.
    let started = (_: Reply) => {};
    s.once("/pipelines/p1/run", () => new Promise<Reply>(done => { started = done; }));
    screen.click(t("playbook.start"));
    await flush();
    books.close();
    started({ status: 201, body: { id: "r1" } });
    await flush();
    const calls = s.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.calls).toHaveLength(calls);
    screen.click(t("playbook.title"));
    await flush();
    expect(screen.text()).toContain(t("playbook.started"));
    expect(screen.all(".memory-ask")).toHaveLength(0);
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

it("a sign-out while the list of workflows is read again takes the question away", async () => {
  const s = memoryServer();
  s.other = (_m, path) => path === "/companies" ? { status: 200, body: [{ id: "c1", name: "One", status: "ACTIVE" }] }
    : path.startsWith("/pipelines?") ? { status: 200, body: [{ id: "p1", name: "Report", companyId: "c1", steps: [{}] }] }
    : path.endsWith("/cost-quote") ? { status: 200, body: quote("p1") } : { status: 201, body: { id: "r1" } };
  let alive = true;
  screen.root.append(mountRunStart({ t, cfg: config(), fetchImpl: s.fetchImpl, alive: () => alive, lease: () => () => alive,
    gate: async () => ({ ok: true }), settle: async () => {}, ask: async () => null }) as never);
  screen.click(t("runStart.load"));
  await vi.advanceTimersByTimeAsync(1_000);
  screen.click("Run Report");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(screen.all(".memory-ask")).toHaveLength(1);
  let answered = (_: Reply) => {};
  s.once("/companies", () => new Promise<Reply>(done => { answered = done; }));
  screen.click(t("scopeBudget.reload"));
  await flush();
  alive = false;
  answered({ status: 200, body: [] });
  await flush();
  expect(screen.all(".memory-ask")).toHaveLength(0);
});

it("a playbook's question below the screen has a sign beside its Start button, only while it asks and is not seen", async () => {
  let seen = (_: boolean) => {};
  const disconnect = vi.fn();
  const observe = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(run: (entries: { isIntersecting: boolean }[]) => void) { seen = now => run([{ isIntersecting: now }]); }
    observe = observe;
    disconnect = disconnect;
  });
  const s = memoryServer();
  const item = (id: string) => ({ id, name: id, stepCount: 1, imported: false, cap: null, refusal: null });
  s.other = (_m, path) => path.startsWith("/marketplace") ? { status: 200, body: { items: [item("p1"), item("p2")], nextCursor: null } }
    : path.endsWith("/cost-quote") ? { status: 200, body: quote("p2") } : { status: 201, body: { id: "r1" } };
  const books = mountPlaybooks({ t, cfg: config(), fetchImpl: s.fetchImpl });
  screen.root.append(books.control as never, books.root as never);
  await books.probe();
  screen.click(t("playbook.title"));
  await flush();
  const signs = () => screen.all(".playbook-asks").filter(n => visible(n));
  const starts = () => screen.all(".playbook-line");
  starts()[1]!.children[0]!.click();
  expect(signs()).toHaveLength(0); // nothing is asked yet
  await flush();
  expect(signs()).toHaveLength(1);
  expect(observe.mock.lastCall![0]).toBe(screen.all(".memory-ask")[0]);
  expect(signs()[0]!.textContent).toBe(`\u2193 ${t("memoryAsk.title")}`);
  expect(signs()[0]!.parentNode).toBe(starts()[1]);
  seen(true);
  expect(signs()).toHaveLength(0);
  seen(false);
  expect(signs()).toHaveLength(1);
  disconnect.mockClear();
  await vi.advanceTimersByTimeAsync(1_000);
  starts()[1]!.children[0]!.click(); // a second start: the question before is watched no more
  await flush();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(signs()).toHaveLength(1);
  screen.click(t("playbook.title")); // the list is read again
  await flush();
  expect(signs()[0]!.parentNode).toBe(starts()[1]);
  const beside = () => { seen(false); expect(signs().map(n => n.parentNode)).toEqual([starts()[1]]); };
  const startFirst = async () => { await vi.advanceTimersByTimeAsync(1_000); starts()[0]!.children[0]!.click(); await flush(); };
  // A start of the other one that the server refuses asks about nothing new: the sign stays.
  s.once("/pipelines/p1/cost-quote", () => ({ status: 200, body: quote("p1") }));
  s.once("/pipelines/p1/run", () => ({ status: 402, body: {} }));
  await startFirst();
  expect(s.calls.filter(c => c.path.startsWith("/pipelines/p1/run?"))).toHaveLength(1);
  beside();
  // Nor one that is cancelled at its cost question.
  s.once("/pipelines/p1/cost-quote", () => ({ status: 200, body: { ...quote("p1"), consentRequired: true } }));
  await startFirst();
  beside();
  screen.all("[role=dialog]")[0]!.run({ type: "keydown", key: "Escape", preventDefault() {}, stopPropagation() {} });
  await flush();
  expect(screen.all("[role=dialog]")).toHaveLength(0);
  expect(s.calls.filter(c => c.path.startsWith("/pipelines/p1/run?"))).toHaveLength(1);
  beside();
  s.run.status = "COMPLETED";
  await vi.advanceTimersByTimeAsync(15_000);
  expect(screen.text()).toContain(OVER);
  expect(signs()).toHaveLength(0);
  disconnect.mockClear();
  books.close();
  expect(disconnect).toHaveBeenCalled();
});

it("the sign shares the line of its button and never wraps", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.playbook-line \{ display: flex;/);
  expect(css).toMatch(/\.playbook-asks \{ flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap;/);
});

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
