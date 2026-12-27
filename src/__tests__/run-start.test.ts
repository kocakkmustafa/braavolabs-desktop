import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOCALES, makeT } from "../i18n";
import { askRunCostConsentModal } from "../run-cost-consent-ui";
import { mountRunStart, outcomeText, runnableWorkflows, type RunStartDeps } from "../run-start";

// The whole path against a fake server that applies the consent rule of the contract.
class El {
  children: any[] = []; text = ""; value = ""; className = ""; dir = ""; type = ""; disabled = false; hidden = false; checked = false;
  parent: El | null = null; style: any = {}; attrs: Record<string, string> = {}; listeners: Record<string, ((e: any) => void)[]> = {};
  constructor(public tag: string) {}
  set textContent(v: string) { this.children = []; this.text = v; }
  get textContent(): string { return this.text + this.children.map(c => (typeof c === "string" ? c : c.textContent)).join(""); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  append(...n: any[]) { for (const c of n) if (c instanceof El) c.parent = this; this.children.push(...n); }
  replaceChildren(...n: any[]) { this.children = []; this.text = ""; this.append(...n); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  addEventListener(t: string, f: (e: any) => void) { (this.listeners[t] ??= []).push(f); }
  removeEventListener() {}
  focus() { doc.activeElement = this; }
  fire(t: string, e: any = {}) { if (t === "click" && this.disabled) return; for (const f of this.listeners[t] ?? []) f(e); }
  find(tag: string): El[] { return this.children.flatMap(c => typeof c === "string" ? [] : [...(c.tag === tag ? [c] : []), ...c.find(tag)]); }
}
let doc: { createElement: (t: string) => El; activeElement: El | null; body: El };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  doc = { createElement: tag => new El(tag), activeElement: null, body: new El("body") };
  vi.stubGlobal("document", doc);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const t = makeT("en");
const flush = () => vi.advanceTimersByTimeAsync(0);
const REAL = { isTrusted: true };
const pipeline = (over = {}) => ({ id: "p1", name: "Weekly report", companyId: "c1", steps: [{}], ...over });

/** Applies the rule: without the exact current consent no run is created. */
function server(o: { on?: boolean; pipelines?: unknown[] } = {}) {
  const s = {
    on: o.on ?? true, revision: "a", runs: 0, calls: [] as { method: string; path: string; body: any }[],
    answerRun: undefined as undefined | (() => { status: number; body: unknown }),
    validForMs: 600_000,
    fetchImpl: async (url: string, init: any) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/run")) expect(u.searchParams.get("once")).toMatch(/^[0-9a-f-]{36}$/); // one id per press
      u.searchParams.delete("once");
      const path = u.pathname.replace("/api/v1", "") + u.search;
      const body = init.body ? JSON.parse(init.body) : undefined;
      s.calls.push({ method: init.method ?? "GET", path, body });
      const r = route(path, body);
      return { status: r.status, ok: r.status < 400, statusText: "", headers: new Headers(), json: async () => r.body };
    },
    posts: () => s.calls.filter(c => c.path.endsWith("/run")),
  };
  const quote = (id: string, budget: any) => {
    const usd = budget ? budget.maxUsd.toFixed(6) : null;
    return { version: "run-cost-quote.v1", pipelineId: id, status: usd ? "verified" : "unbounded", upperBoundUsd: usd, taskBudgetUsd: usd,
      enforcedBy: usd ? "provider-spend-cap" : null, unverifiedReasons: [],
      quoteId: s.revision.repeat(63) + (usd ? "1" : "0"), validUntil: new Date(Date.now() + s.validForMs).toISOString() };
  };
  const route = (path: string, body: any): { status: number; body: unknown } => {
    if (path === "/companies") return { status: 200, body: [{ id: "c1", name: "One", status: "ACTIVE" }, { id: "c2", name: "Two", status: "PAUSED" }] };
    if (path.startsWith("/pipelines?")) return { status: 200, body: o.pipelines ?? [pipeline(), pipeline({ id: "p2", name: "Empty", steps: [] })] };
    if (path === "/pipelines/p1/cost-quote") return { status: 200, body: { quote: quote("p1", body.budget), consentRequired: s.on } };
    if (path === "/pipelines/p1/run") {
      if (s.answerRun) return s.answerRun();
      const now = quote("p1", body.budget);
      if (s.on && !body.costConsent) return { status: 409, body: { code: "cost-consent-required", details: { quote: now } } };
      if (s.on && (body.costConsent.quoteId !== now.quoteId || body.costConsent.upperBoundUsd !== now.upperBoundUsd)) {
        return { status: 409, body: { code: "cost-consent-stale", details: { quote: now } } };
      }
      s.runs++;
      return { status: 201, body: { id: `run_${s.runs}`, jobId: "j" } };
    }
    return { status: 404, body: {} };
  };
  return s;
}

async function mounted(s: ReturnType<typeof server>, over: Partial<RunStartDeps> = {}) {
  const state = { alive: true, epoch: 0 };
  const gate = vi.fn(async (): Promise<{ ok: true } | { ok: false; reason: string }> => ({ ok: true }));
  const settle = vi.fn(async () => {});
  const root = mountRunStart({ t, cfg: { apiUrl: "https://example.invalid/api/v1", token: randomUUID() }, fetchImpl: s.fetchImpl,
    alive: () => state.alive, lease: () => { const e = state.epoch; return () => state.alive && e === state.epoch; }, gate, settle,
    ask: (offer, live, note) => askRunCostConsentModal({ host: doc.body as never, live }, offer, t, note), ...over }) as unknown as El;
  expect(s.calls).toEqual([]); // nothing is requested by showing the panel
  root.find("button")[0].fire("click", REAL);
  await flush();
  await vi.advanceTimersByTimeAsync(1000);
  const run = () => root.find("button").filter(b => b.text === "Run")[0];
  const status = () => root.children[root.children.length - 1] as El;
  const dialog = () => doc.body.find("div").find(e => e.className === "approve-card");
  const approve = async () => {
    const d = dialog()!;
    const [ack] = d.find("input");
    if (ack) { ack.checked = true; ack.fire("change"); }
    d.find("button")[0].fire("click", REAL);
    await flush();
  };
  return { root, state, gate, settle, run, status, dialog, approve, budget: () => root.find("input")[0], click: async () => { run().fire("click", REAL); await flush(); } };
}

it("lists only runnable workflows of the chosen company", async () => {
  const s = server();
  const p = await mounted(s);
  expect(s.calls.map(c => c.path)).toEqual(["/companies", "/pipelines?companyId=c1"]);
  expect(p.root.find("option").map(o => o.text)).toEqual(["One"]);
  expect(p.root.textContent).toContain("Weekly report");
  expect(p.root.textContent).not.toContain("Empty");
  expect(p.run().attrs["aria-label"]).toBe("Run Weekly report");
  expect(runnableWorkflows([pipeline({ companyId: "c9" }), null, pipeline({ steps: undefined })], "c1")).toEqual([]);
  expect(() => runnableWorkflows({}, "c1")).toThrow();
});

it("starts once with the exact approved limit and shows the run id", async () => {
  const s = server();
  const p = await mounted(s);
  p.budget().value = "2.50";
  await p.click();
  expect(p.gate).toHaveBeenCalledTimes(1);
  expect(p.dialog()!.textContent).toContain("USD 2.50");
  expect(p.dialog()!.textContent).toContain("Workflow: Weekly report");
  expect(s.posts()).toHaveLength(0);
  await p.approve();
  expect(s.posts().map(c => c.body)).toEqual([{ budget: { maxUsd: 2.5 }, costConsent: { quoteId: "a".repeat(63) + "1", upperBoundUsd: "2.500000" } }]);
  expect(s.calls.find(c => c.path.endsWith("/cost-quote"))!.body).toEqual({ budget: { maxUsd: 2.5 } });
  expect(p.status().textContent).toContain("run_1");
  expect(p.settle).toHaveBeenCalledWith("success", { summary: expect.any(String) });
  expect(doc.body.children).toHaveLength(0);
});

it("an unknown limit is approved as null, never as an amount", async () => {
  const s = server();
  const p = await mounted(s);
  await p.click();
  expect(p.dialog()!.textContent).not.toMatch(/USD \d/);
  await p.approve();
  expect(s.posts()[0].body).toEqual({ costConsent: { quoteId: "a".repeat(63) + "0", upperBoundUsd: null } });
  expect(s.runs).toBe(1);
});

it("a double click, a scripted click and a late second click start nothing more", async () => {
  const s = server();
  const p = await mounted(s);
  p.run().fire("click", { isTrusted: false });
  await flush();
  expect(p.gate).not.toHaveBeenCalled();
  p.run().fire("click", REAL); p.run().fire("click", REAL);
  await flush();
  await p.approve();
  await p.click(); // inside the quiet second
  expect(p.gate).toHaveBeenCalledTimes(1);
  expect(s.runs).toBe(1);
});

it.each(["1,5", "0", "-1", "1.1234567", "abc", "1e3"])("budget %s sends nothing", async typed => {
  const s = server();
  const p = await mounted(s);
  const before = s.calls.length;
  p.budget().value = typed;
  await p.click();
  expect(p.gate).not.toHaveBeenCalled();
  expect(s.calls).toHaveLength(before);
  expect(p.status().textContent).toBe(t("runStart.budgetInvalid"));
});

it("a changed limit needs its own gate and its own approval, with the reason shown", async () => {
  const s = server();
  const p = await mounted(s);
  await p.click();
  s.revision = "b";
  await p.approve();
  expect(s.runs).toBe(0);
  expect(s.posts()).toHaveLength(1); // the new offer waits for the person
  expect(p.gate).toHaveBeenCalledTimes(2);
  expect(p.dialog()!.textContent).toContain(t("runCost.stale"));
  await p.approve();
  expect(s.runs).toBe(1);
  expect(s.posts()[1].body.costConsent.quoteId).toBe("b".repeat(63) + "0");
  expect(s.calls.filter(c => c.path.endsWith("/cost-quote"))).toHaveLength(1);
  expect(p.settle.mock.calls.map(c => (c as unknown[])[0])).toEqual(["error", "success"]);
});

it("declined, lapsed after five minutes and a refused gate start nothing", async () => {
  const s = server();
  s.validForMs = -60_000; // this computer's clock runs ahead of the server's
  const p = await mounted(s);
  await p.click();
  p.dialog()!.find("button")[1].fire("click", REAL);
  await flush();
  expect(p.status().textContent).toBe(t("runStart.declined"));
  await vi.advanceTimersByTimeAsync(1000);
  await p.click();
  await vi.advanceTimersByTimeAsync(299_000);
  expect(p.dialog()).toBeDefined();
  await vi.advanceTimersByTimeAsync(1_001);
  expect(p.dialog()).toBeUndefined();
  expect(p.status().textContent).toBe(t("runCost.expired"));
  await vi.advanceTimersByTimeAsync(1000);
  p.gate.mockResolvedValueOnce({ ok: false, reason: "Not allowed" });
  await p.click();
  expect(p.status().textContent).toBe(t("runStart.declined") + " Not allowed");
  expect(s.posts()).toHaveLength(0);
});

it.each([
  [() => { throw new Error("net"); }, "runStart.unknown"],
  [() => ({ status: 503, body: {} }), "runStart.unknown"],
  [() => ({ status: 408, body: {} }), "runStart.unknown"],
  [() => ({ status: 201, body: {} }), "runStart.unknown"],
  [() => ({ status: 402, body: {} }), "runStart.refused"],
  [() => ({ status: 409, body: { code: "cost-consent-stale", details: { quote: null } } }), "runStart.noQuote"],
])("an unclear answer is said to be unknown and is never repeated (%#)", async (answer, key) => {
  const s = server();
  const p = await mounted(s);
  s.answerRun = answer as never;
  await p.click();
  await p.approve();
  await vi.advanceTimersByTimeAsync(5000);
  expect(s.posts()).toHaveLength(1);
  expect(p.status().textContent).toBe(t(key as never, { status: 402 }));
});

it("stop-all or sign-out while the offer is open closes it and sends nothing", async () => {
  for (const end of ["stop", "signout"] as const) {
    const s = server();
    const p = await mounted(s);
    await p.click();
    expect(p.dialog()).toBeDefined();
    if (end === "stop") p.state.epoch++; else p.state.alive = false;
    await vi.advanceTimersByTimeAsync(300);
    expect(p.dialog()).toBeUndefined();
    expect(s.posts()).toHaveLength(0);
    expect(p.status().textContent).toBe(end === "stop" ? t("runStart.declined") : "");
  }
});

it("an audit failure is shown beside the started run and starts nothing else", async () => {
  const s = server();
  const p = await mounted(s, { settle: async () => { throw new Error("audit"); } });
  await p.click();
  await p.approve();
  await flush();
  expect(p.status().textContent).toContain("run_1");
  expect(p.status().textContent).toContain(t("setup.jobAudit"));
  expect(s.runs).toBe(1);
});

it("server switch off: the start goes without consent and without a question", async () => {
  const s = server({ on: false });
  const p = await mounted(s);
  await p.click();
  expect(p.dialog()).toBeUndefined();
  expect(s.posts().map(c => c.body)).toEqual([{}]);
  expect(s.runs).toBe(1);
});

it("is mounted only behind the flag, and every outcome has text in every language", () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  expect(ui.match(/mountRunStart\(/g)).toHaveLength(1);
  expect(ui).toMatch(/if \(cfg\.token && isRunCostConsentEnabled\(\)\) builderHost\.after\(mountRunStart\(/);
  const setup = readFileSync(new URL("../setup-view.ts", import.meta.url), "utf8");
  expect(setup).toContain("isRunCostConsentEnabled(deps.storage) ? deps.jobCost : undefined)");
  for (const l of LOCALES) {
    for (const o of [{ status: "declined" }, { status: "refused", reason: "expired" }, { status: "quote-failed", reason: "malformed" },
      { status: "failed", httpStatus: 0 }, { status: "failed", httpStatus: 422 }, { status: "started", run: { id: "r" } }] as const) {
      expect(outcomeText(o, false, makeT(l)).text).not.toMatch(/^$|runStart\.|runCost\.|\{/);
    }
  }
});
