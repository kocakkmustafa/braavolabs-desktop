import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopDaemonWork, settleWithin, STOP_STEP_TIMEOUT_MS } from "../hard-stop";
import type { DaemonStopOutcome } from "../daemon-client";
import { mountScopeBudgets } from "../scope-budgets-view";

// BRA-231 PR-3: the ACTUAL killEverything of ui.ts (extracted like companion-ui.test.ts does) runs the daemon step
// between the native fence and the relay teardown; the phone is told before and after the daemon step.
// BRA-260 review: every call of the stop has a time limit, and overlapping stops share one "in progress" counter.

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "killEverything")!;
const compiled = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

afterEach(() => { vi.useRealTimers(); });

interface Opts { dispatch?: (hard: boolean) => Promise<string>; computer?: () => Promise<boolean>; phone?: boolean; audit?: () => Promise<void>; invalidate?: () => Promise<void>; relay?: () => Promise<void>; browser?: () => Promise<unknown>; aborts?: Record<string, () => void>; settle?: () => Promise<void>; words?: Record<string, string | undefined> }
function run(daemon: (() => Promise<DaemonStopOutcome>) | null, opts: Opts = {}) {
  const order: string[] = [];
  const ctx: Record<string, unknown> = {
    settleAllApprovals: () => { order.push("approvals"); return 2; },
    activeProfileAbort: vi.fn(), activeWebhookAbort: vi.fn(), activeBudgetAbort: vi.fn(), activeUsageAbort: vi.fn(), activeRoomAbort: vi.fn(), activeReceiptAbort: vi.fn(), activeLibraryAbort: vi.fn(), activeBrowserReset: vi.fn(), activeComputerStop: opts.computer ?? null,
    ...opts.aborts,
    activeDispatchStopper: opts.dispatch ?? (() => { order.push("fence"); }),
    activeRelayStopper: opts.relay ?? (async () => { order.push("relay"); }),
    stopsRunning: 0, stopEpoch: 0,
    activeDaemonStopper: daemon && (async () => { order.push((ctx.stopsRunning as number) > 0 ? "daemon(flag on)" : "daemon(flag OFF)"); return daemon(); }),
    activeAuditSender: opts.phone === false ? null : opts.audit ?? (async (text: string) => { order.push(`phone:${text.split(":")[0]}:${text.includes("WARNING") ? "warn" : "info"}`); }),
    stopDaemonWork, settleWithin, STOP_STEP_TIMEOUT_MS,
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a), clearTimeout: (...a: Parameters<typeof clearTimeout>) => clearTimeout(...a),
    Date, Promise,
    globalThis: opts.browser ? { __TAURI__: { core: { invoke: (cmd: string) => { order.push(cmd); return opts.browser!(); } } } } : {},
  };
  const killEverything = runInNewContext(`${compiled}\nkillEverything`, ctx) as (gov: { invalidate(): Promise<void>; settle(...line: unknown[]): Promise<void> }, words?: Record<string, string | undefined>) => Promise<{ approvals: number; native: boolean; browser: string; relay: string; daemon: DaemonStopOutcome }>;
  const settle = vi.fn(async (..._line: unknown[]) => {});
  const start = () => killEverything({ settle: opts.settle ?? settle, invalidate: opts.invalidate ?? (async () => { order.push("native"); }) }, ...(opts.words ? [opts.words] : []));
  return { order, ctx, start, settle, result: start() };
}

describe("killEverything + daemon (actual ui.ts function)", () => {
  it("rejects approvals, fences the native dialog, tells the phone, stops the daemon, tells the phone the result, THEN tears the relay down", async () => {
    const { order, ctx, result } = run(async () => ({ kind: "stopped", runs: 3, approvals: 1 }));
    expect(ctx.activeWebhookAbort).toHaveBeenCalledOnce();
    expect(ctx.activeProfileAbort).toHaveBeenCalledOnce();
    expect(ctx.activeBudgetAbort).toHaveBeenCalledOnce();
    expect(ctx.activeUsageAbort).toHaveBeenCalledOnce();
    expect(ctx.activeLibraryAbort).toHaveBeenCalledOnce();
    expect(ctx.activeRoomAbort).toHaveBeenCalledOnce();
    expect(ctx.activeReceiptAbort).toHaveBeenCalledOnce();
    expect(ctx.activeBrowserReset).toHaveBeenCalledOnce();
    expect(ctx.stopsRunning).toBe(1);                                         // set before the first await: the phone is refused from the first moment
    expect(await result).toMatchObject({ approvals: 2, native: true, relay: "stopped", daemon: { kind: "stopped", runs: 3, approvals: 1 } });
    expect(ctx.stopsRunning).toBe(0);                                         // and released when the stop is over
    expect(order).toEqual(["approvals", "fence", "native", "phone:stop:info", "daemon(flag on)", "phone:stop:info", "relay"]);
  });

  it("a host without the stop route (no Rust step yet): everything else still runs and the result says 'unsupported'", async () => {
    const { order, result } = run(async () => ({ kind: "unsupported" }));
    expect(await result).toMatchObject({ approvals: 2, relay: "stopped", daemon: { kind: "unsupported" } });
    expect(order.at(-1)).toBe("relay");
  });

  it("503 / gate not saved: the warning goes to the phone as a WARNING line and into the result", async () => {
    const { order, result } = run(async () => ({ kind: "not-blocking", message: "new work is NOT blocked" }));
    expect((await result).daemon).toEqual({ kind: "not-blocking", message: "new work is NOT blocked" });
    expect(order).toContain("phone:WARNING stop:warn");
  });

  it("no daemon client at all, or no companion: still stops what it can and never throws", async () => {
    expect((await run(null).result).daemon).toEqual({ kind: "unsupported" });
    const r = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { phone: false });
    expect((await r.result).daemon).toMatchObject({ kind: "stopped" });
    expect(r.order.filter(o => o.startsWith("phone"))).toEqual([]);
  });

  it("a daemon step that throws does not stop the relay teardown", async () => {
    const { order, result } = run(async () => { throw new Error("ipc gone"); });
    expect((await result).daemon).toEqual({ kind: "unreachable", message: "ipc gone" });
    expect(order.at(-1)).toBe("relay");
  });

  it("negative (BRA-260 review a): two Stops pressed in a row — the first one finishing does NOT lift the refusal while the second is still running", async () => {
    let releaseSecond!: () => void;
    const slow = new Promise<DaemonStopOutcome>(resolve => { releaseSecond = () => resolve({ kind: "stopped", runs: 0, approvals: 0 }); });
    let calls = 0;
    // the first press gets its daemon answer at once, the second one's answer is held back until we release it
    const a = run(async () => (++calls === 1 ? { kind: "stopped", runs: 0, approvals: 0 } : slow));
    const second = a.start();                                                  // same ctx, same counter: a second press
    expect(a.ctx.stopsRunning).toBe(2);
    await a.result;                                                            // the first finishes
    expect(a.ctx.stopsRunning).toBe(1);                                        // the second is still running → still refusing
    releaseSecond();
    await second;
    expect(a.ctx.stopsRunning).toBe(0);
  });

  it("negative (BRA-260 review a): a native-authority call that never returns is cut off; the rest of Stop still happens", async () => {
    vi.useFakeTimers();
    const { order, result } = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { invalidate: () => new Promise<void>(() => {}) });
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    expect(await result).toMatchObject({ native: false, relay: "stopped", daemon: { kind: "stopped" } });
    expect(order.at(-1)).toBe("relay");
  });

  it("sends browser disconnect before awaiting authority revocation", async () => {
    const pending = deferredReply<void>();
    const { order, result } = run(null, { invalidate: () => pending.promise, browser: async () => undefined });
    const immediate = order.slice();
    pending.resolve();
    expect(immediate).toEqual(["approvals", "fence", "browser_disconnect"]);
    expect(await result).toMatchObject({ browser: "requested", native: true });
  });

  it.each(["throw", "reject"])("reports a browser %s without losing the other Stop steps", async mode => {
    const { result } = run(null, { browser: () => {
      if (mode === "throw") throw new Error("offline");
      return Promise.reject(new Error("offline"));
    } });
    expect(await result).toMatchObject({ browser: "failed", native: true, relay: "stopped" });
  });

  it("negative (BRA-260 review a): a phone teardown that never returns is reported as 'failed' after the limit, and the browser step still runs", async () => {
    vi.useFakeTimers();
    const { order, result } = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { relay: () => new Promise<void>(() => {}), browser: async () => undefined });
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    expect(await result).toMatchObject({ relay: "failed" });
    expect(order.filter(step => step === "browser_disconnect")).toHaveLength(1);
    expect(order.indexOf("browser_disconnect")).toBeLessThan(order.indexOf("daemon(flag on)"));
  });

  it("negative (BRA-260 review a): a browser disconnect that never returns does not hold Stop; worst case is bounded", async () => {
    vi.useFakeTimers();
    const { ctx, result } = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { browser: () => new Promise<unknown>(() => {}) });
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    expect(await result).toMatchObject({ browser: "failed", daemon: { kind: "stopped" } });
    expect(ctx.stopsRunning).toBe(0);
  });

  it("the worst case is measured, not added up: with EVERY step hanging (native, both phone lines, daemon, relay, browser) Stop still ends within 20 s of virtual time", async () => {
    vi.useFakeTimers();
    const never = () => new Promise<never>(() => {});
    const { ctx, result } = run(never, { dispatch: async () => "unknown", invalidate: never, relay: never, browser: never, audit: never });
    let settled = false;
    void result.then(() => { settled = true; });
    const t0 = Date.now();
    while (!settled && Date.now() - t0 < 60_000) await vi.advanceTimersByTimeAsync(100);
    const elapsed = Date.now() - t0;
    expect(settled).toBe(true);
    expect(elapsed).toBeLessThanOrEqual(20_000);
    // 4 s native and browser together + 1.5 s phone + 8 s daemon + 1.5 s phone + 0.9 s Compare audit + 4 s relay = 19.9 s: a step that lost its limit would show here
    expect(elapsed).toBeGreaterThanOrEqual(19_000);
    expect(ctx.stopsRunning).toBe(0);
  });
});

describe("what a phone's Stop could not confirm (MOB-07)", () => {
  const words = { failedNative: "native?", failedComputer: "computer?", failedBrowser: "browser?" };
  const never = () => new Promise<never>(() => {});
  /** What the phone is told besides the lines every Stop sends. */
  function stopped(opts: Opts) {
    const lines: string[] = [];
    const r = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { ...opts, audit: async (...line: unknown[]) => { lines.push(String(line[0])); r.order.push("line"); } });
    return { ...r, lines, extra: () => lines.filter(l => !l.includes("stop:")) };
  }

  it("is said before the relay goes: a step that failed or did not answer, and work that may go on", async () => {
    vi.useFakeTimers();
    const s = stopped({ words: { ...words, mayFinish: "may go on" }, invalidate: never, computer: async () => false, browser: async () => { throw new Error("offline"); } });
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    await s.result;
    expect(s.extra()).toEqual(["may go on native? computer? browser?"]);
    expect(s.order.slice(-2)).toEqual(["line", "relay"]);
  });

  it("nothing is said when each step was confirmed, and nothing changes for a Stop on this computer", async () => {
    const fine = stopped({ words, computer: async () => true, browser: async () => undefined });
    await fine.result;
    expect(fine.extra()).toEqual([]);
    const here = stopped({ computer: async () => false, browser: async () => { throw new Error("offline"); } });
    await here.result;
    expect(here.extra()).toEqual([]);
  });

  it("a computer step without an answer is told as not confirmed, and the relay still ends", async () => {
    vi.useFakeTimers();
    const s = stopped({ words, computer: never, browser: async () => undefined });
    void s.result;
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    expect(s.extra()).toEqual(["computer?"]);
    expect(s.order.at(-1)).toBe("relay");
  });
});

function deferredReply<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Exercise Stop and both real gates in one context. No native calls or real tokens.
function approvalRace() {
  const { ctx, result, start } = run(null);
  const gates = ["gateAction", "gateForToken", "declineReason"].map(name =>
    source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)!.getText(source)).join("\n");
  const pending = { decision: "require-approval", actionId: "test-id", reason: "test" };
  const modal = vi.fn(async () => ({ approved: true }));
  Object.assign(ctx, { showApprovalModal: modal, APPROVAL_LIFETIME_MS: 120_000 });
  const code = ts.transpileModule(gates, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const gate = runInNewContext(code + ";({gateAction,gateForToken})", ctx);
  const gov = {
    request: vi.fn(async () => pending), approve: vi.fn(async () => ({ token: "fixture" })),
    reject: vi.fn(async () => {}), consume: vi.fn(async () => true), observePrepared: vi.fn(),
  };
  const deps = { gov, t: (key: string) => key };
  return { ctx, result, start, gate, modal, pending, gov, deps };
}

describe("BRA-231 Stop across local approvals", () => {
  it.each(["gateAction", "gateForToken"])("%s refuses requests during Stop and accepts fresh ones after", async name => {
    const f = approvalRace();
    const attempt = () => f.gate[name](f.deps, "test", {});
    expect(await attempt()).toMatchObject({ ok: false });
    expect(f.gov.request).not.toHaveBeenCalled();
    await f.result;
    expect(await attempt()).toMatchObject({ ok: true });
  });

  it.each(["gateAction", "gateForToken"])("%s rejects a pending request delivered after Stop finished", async name => {
    const f = approvalRace();
    await f.result;
    const reply = deferredReply<typeof f.pending>();
    f.gov.request.mockReturnValueOnce(reply.promise);
    const result = f.gate[name](f.deps, "test", {});
    await f.start();
    reply.resolve(f.pending);
    expect(await result).toMatchObject({ ok: false });
    expect(f.gov.reject).toHaveBeenCalledWith("test-id");
    expect(f.modal).not.toHaveBeenCalled();
  });

  it.each(["gateAction", "gateForToken"])("%s discards a late native grant after Stop", async name => {
    const f = approvalRace();
    await f.result;
    const reply = deferredReply<{ token: string }>();
    f.gov.approve.mockReturnValueOnce(reply.promise);
    const result = f.gate[name](f.deps, "test", {});
    await vi.waitFor(() => expect(f.gov.approve).toHaveBeenCalledOnce());
    await f.start();
    reply.resolve({ token: "stale" });
    expect(await result).toMatchObject({ ok: false });
    expect(f.gov.consume).not.toHaveBeenCalled();
  });

  it("does not authorize webview work after a late consume", async () => {
    const f = approvalRace();
    await f.result;
    const reply = deferredReply<boolean>();
    f.gov.consume.mockReturnValueOnce(reply.promise);
    const result = f.gate.gateAction(f.deps, "test", {});
    await vi.waitFor(() => expect(f.gov.consume).toHaveBeenCalledOnce());
    await f.start();
    reply.resolve(true);
    expect(await result).toMatchObject({ ok: false });
  });
});

it("does not mirror a host-prepared approval that crossed Stop", async () => {
  const f = approvalRace();
  await f.result;
  const epoch = f.ctx.stopEpoch;
  await f.start();
  expect(await f.gate.gateForToken(f.deps, "mcp.tool", {}, f.pending, epoch)).toMatchObject({ ok: false });
  expect(f.gov.observePrepared).not.toHaveBeenCalled();
  expect(f.gov.reject).toHaveBeenCalledWith("test-id");
  expect(f.modal).not.toHaveBeenCalled();
});

it.each(["Stop during lookup", "selection change during approval request"])("retires discovery on %s", async scenario => {
  const f = approvalRace();
  await f.result;
  const lookup = deferredReply<Record<string, unknown>>();
  const mcp = { listServers: vi.fn(() => lookup.promise), listTools: vi.fn() };
  const node = () => ({ style: {}, append: vi.fn() });
  const start = source.text.indexOf("const loadTools = async (server: string)");
  const body = source.text.slice(start, source.text.indexOf("const refresh = async", start));
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  Object.assign(f.ctx, { mcp, deps: f.deps, discovery: 0, t: f.deps.t, checkCapability: async () => true,
    toolsPanel: node(), el: node, document: { createTextNode: node }, showTools: vi.fn() });
  const load = runInNewContext(js + ";loadTools", f.ctx);
  const reply = deferredReply<typeof f.pending>();
  f.gov.request.mockReturnValueOnce(reply.promise);
  const result = load("fixture");
  await vi.waitFor(() => expect(mcp.listServers).toHaveBeenCalledOnce());
  if (scenario === "Stop during lookup") {
    await f.start();
    lookup.resolve({ fixture: { command: "runner" } });
    await result;
    expect(f.ctx.toolsPanel).toMatchObject({ style: { display: "none" } });
    expect(f.gov.request).not.toHaveBeenCalled();
  } else {
    lookup.resolve({ fixture: { command: "runner" } });
    await vi.waitFor(() => expect(f.gov.request).toHaveBeenCalledOnce());
    f.ctx.discovery = 2;
    reply.resolve(f.pending);
    await result;
    expect(f.gov.reject).toHaveBeenCalledWith("test-id");
  }
  expect(f.modal).not.toHaveBeenCalled();
  expect(mcp.listTools).not.toHaveBeenCalled();
});

it("rejects a browser approval delivered after workspace disposal without opening a modal", async () => {
  const f = approvalRace();
  await f.result;
  let disposed = false;
  const reply = deferredReply<typeof f.pending>();
  f.gov.request.mockReturnValueOnce(reply.promise);
  const result = f.gate.gateForToken(f.deps, "browser.read", {}, undefined, f.ctx.stopEpoch, () => !disposed);
  disposed = true;
  reply.resolve(f.pending);
  expect(await result).toMatchObject({ ok: false });
  expect(f.gov.reject).toHaveBeenCalledWith("test-id");
  expect(f.modal).not.toHaveBeenCalled();
});

it("requests computer session termination before waiting for other Stop steps", async () => {
  const pending = deferredReply<void>();
  const computer = vi.fn(async () => false);
  const f = run(null, { computer, invalidate: () => pending.promise });
  expect(computer).toHaveBeenCalledOnce();
  pending.resolve();
  expect(await f.result).toMatchObject({ computer: "failed", relay: "stopped", native: true });
});

it("isolates a computer stop error from authority and relay teardown", async () => {
  const f = run(null, { computer: async () => { throw new Error("offline"); } });
  expect(await f.result).toMatchObject({ computer: "failed", relay: "stopped", native: true });
});

function uiFunction(name: string, ctx: Record<string, unknown>) {
  const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)!;
  const js = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(js + ";" + name, ctx);
}

describe("workspace approval lifetime", () => {
  it.each(["gateAction", "gateForToken"])("%s rejects a prompt delivered after teardown", async name => {
    const f = approvalRace();
    await f.result;
    const reply = deferredReply<typeof f.pending>();
    f.gov.request.mockReturnValueOnce(reply.promise);
    const result = f.gate[name](f.deps, "test", {});
    Object.assign(f.ctx, { renderGeneration: 0, disposeWorkspace: vi.fn(), disposeMotionPreference: null, disposeActiveInbox: vi.fn() });
    uiFunction("runWorkspaceTeardown", f.ctx)();
    expect(Reflect.get(f.ctx, "renderGeneration")).toBe(1);
    reply.resolve(f.pending);
    expect(await result).toMatchObject({ ok: false });
    expect(f.gov.reject).toHaveBeenCalledWith("test-id");
    expect(f.modal).not.toHaveBeenCalled();
    expect(await f.gate[name](f.deps, "test", {})).toMatchObject({ ok: true });
  });

  async function launch() {
    const f = approvalRace();
    await f.result;
    let current = true;
    let click!: () => void;
    const writeText = vi.fn(async () => {});
    const settle = vi.fn(async () => {});
    Object.assign(f.gov, { settle });
    Object.assign(f.ctx, {
      navigator: { clipboard: { writeText } }, ltr: (x: unknown) => x,
      buildLaunchCommand: () => ({ cliDelegation: ["fixture"] }),
      VENDOR_SPECS: { fixture: { signIn: "subscription", keyEnv: [] } }, isSpawnVendor: () => true,
      el: () => ({ style: {}, append() {}, setAttribute() {}, removeAttribute() {}, addEventListener(_: string, handler: () => void) { click = handler; } }),
    });
    const spawn = { probeAll: async () => [{ vendor: "fixture", installed: true }] };
    uiFunction("renderLaneBSection", f.ctx)({ ...f.deps, spawn }, () => current);
    await vi.waitFor(() => expect(click).toBeTypeOf("function"));
    return { ...f, click, writeText, settle, dispose: () => { current = false; } };
  }

  it("ignores detached launch controls", async () => {
    const f = await launch();
    f.dispose();
    f.click();
    expect(f.gov.request).not.toHaveBeenCalled();
  });

  it("never reveals a command for a departed owner after consume", async () => {
    const f = await launch();
    const reply = deferredReply<boolean>();
    f.gov.consume.mockReturnValueOnce(reply.promise);
    f.click();
    await vi.waitFor(() => expect(f.gov.consume).toHaveBeenCalledOnce());
    f.dispose();
    reply.resolve(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.writeText).not.toHaveBeenCalled();
    expect(f.settle).not.toHaveBeenCalled();
  });

  it("serializes launch approvals and allows another copy afterwards", async () => {
    const f = await launch();
    f.click();
    f.click();
    await vi.waitFor(() => expect(f.writeText).toHaveBeenCalledWith("fixture"));
    expect(f.gov.request).toHaveBeenCalledOnce();
    f.click();
    await vi.waitFor(() => expect(f.writeText).toHaveBeenCalledTimes(2));
  });
});

it("does not route a delayed Stop to the replacement workspace", async () => {
  const previous = vi.fn(async () => ({ kind: "not-running" } as const));
  const { ctx, result } = run(previous);
  const stop = vi.fn(), audit = vi.fn(), relay = vi.fn();
  Object.assign(ctx, { activeDaemonStopper: stop, activeAuditSender: audit, activeRelayStopper: relay });
  expect(await result).toMatchObject({ relay: "inactive", daemon: { kind: "unreachable" } });
  expect(previous).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
  expect(relay).not.toHaveBeenCalled();
  expect(ctx.activeRelayStopper).toBe(relay);
});

it("checks ownership again after the first phone audit", async () => {
  const previous = vi.fn(async () => ({ kind: "not-running" } as const));
  const fresh = vi.fn();
  const audit = vi.fn(async () => {
    Object.assign(ctx, { activeDaemonStopper: fresh, activeAuditSender: fresh, activeRelayStopper: fresh });
  });
  const { ctx, result } = run(previous, { audit });
  expect(await result).toMatchObject({ relay: "inactive", daemon: { kind: "unreachable" } });
  expect(audit).toHaveBeenCalledOnce();
  expect(previous).not.toHaveBeenCalled();
  expect(fresh).not.toHaveBeenCalled();
});


it("passes hard Stop to dispatch and tells the phone about uncertain Compare before teardown", async () => {
  const dispatch = vi.fn(async (_hard: boolean) => "unknown");
  const { order, result } = run(null, { dispatch });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(true);
  expect(await result).toMatchObject({ compare: "unknown", relay: "stopped" });
  expect(order.slice(-2)).toEqual(["phone:WARNING stop:warn", "relay"]);
});

// EK4-03: the REAL renderLaneBSection of ui.ts, with the real vendor table of spawn.ts: the card follows MAL-10.
describe("Lane-B card sign-in text (EK4-03)", () => {
  async function card(vendor: "claude" | "codex" | "gemini", installed = true, fails = false) {
    const { AGENT_TOOLS, CODEX_KEPT_KEY, VENDOR_SPECS, LISTED_SPECS, isSpawnVendor, riskNote, spawnFallbackMessage } = await import("../spawn");
    const f = approvalRace();
    await f.result;
    const texts: string[] = [];
    const node = () => ({ style: {}, append() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {} });
    Object.assign(f.ctx, {
      AGENT_TOOLS, riskNote, CODEX_KEPT_KEY, VENDOR_SPECS, LISTED_SPECS, isSpawnVendor, spawnFallbackMessage, ltr: (x: unknown) => x,
      buildLaunchCommand: () => ({ cliDelegation: ["fixture"] }),
      el: (_tag: string, _cls?: string, text?: string) => { if (text) texts.push(text); return node(); },
    });
    const t = (key: string, vars?: Record<string, string>) => (vars ? `${key}:${Object.values(vars).join()}` : key);
    const spawn = { probeAll: async () => { if (fails) throw new Error("no host"); return [{ vendor: vendor, installed, risk: riskNote(vendor) }]; } };
    uiFunction("renderLaneBSection", f.ctx)({ ...f.deps, t, spawn }, () => true);
    await vi.waitFor(() => expect(texts.some(x => x.startsWith("laneB.signIn."))).toBe(true));
    return texts;
  }

  it("offers a subscription sign-in for claude only", async () => {
    const texts = await card("claude");
    expect(texts).toContain("laneB.signIn.subscription");
    // the risk note comes from the catalogue, never the fixed English line of the vendor table
    expect(texts).toContain("laneB.risk.subscription");
    expect(texts.join(" ")).not.toMatch(/ToS risk/);
    expect(texts.some(x => /^laneB\.signIn\.(ownKey|keptKey)/.test(x))).toBe(false);
  });

  // AJS-07: whatever the probe says, a listed tool gets no command to copy.
  it.each([true, false])("shows gemini without a launch command (installed %s)", async (installed) => {
    const texts = await card("gemini", installed);
    expect(texts).toContain("laneB.signIn.keyOnly:GEMINI_API_KEY / GOOGLE_API_KEY");
    expect(texts).toContain("laneB.notStartedHere:surface.company");
    expect(texts).not.toContain("laneB.copy");
    expect(texts).not.toContain("gov.governedBadge");
    expect(texts.includes("laneB.notFound:gemini")).toBe(!installed);
    expect(texts).toContain(installed ? "laneB.installed" : "laneB.notInstalled");
  });

  it("still names every tool when the host cannot look for them", async () => {
    const texts = await card("gemini", false, true);
    await vi.waitFor(() => expect(texts).toContain("laneB.notFound:gemini"));
    expect(texts).toContain("laneB.notFound:claude");
    expect(texts).toContain("laneB.notFound:codex");
    expect(texts).not.toContain("laneB.copy");
  });

  it("tells codex needs the customer's own key and never calls it safe", async () => {
    const texts = await card("codex");
    expect(texts).toContain("laneB.signIn.ownKey:OPENAI_API_KEY / CODEX_API_KEY");
    // the kept key and the file to delete stand on the card before the command is copied
    const kept = texts.indexOf("laneB.signIn.keptKey:~/.braavo/codex-home/auth.json");
    expect(kept).toBeGreaterThan(-1);
    expect(kept).toBeLessThan(texts.indexOf("laneB.copy"));
    expect(texts).not.toContain("laneB.signIn.subscription");
    expect(texts).not.toContain("laneB.risk.subscription");
    expect(texts.join(" ")).not.toMatch(/SAFE|lowest risk|ToS risk/);
  });
});

// AJS-03: the monthly limits block of the Approvals page; ui.ts registers its close() as activeBudgetAbort.
describe("Stop and the monthly limits block", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("ends an open budget request at once", async () => {
    vi.stubGlobal("document", { createElement: () => ({ hidden: false, replaceChildren() {} }) });
    let signal: AbortSignal | undefined;
    const fetchImpl = vi.fn((_url: string, init: { signal?: AbortSignal }) => { signal = init.signal; return new Promise<never>(() => {}); });
    const block = mountScopeBudgets({
      t: key => key, cfg: { apiUrl: "https://braavolabs.com/api/v1", token: "tok" } as never, current: () => true, fetchImpl: fetchImpl as never,
    });
    block.open();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(signal?.aborted).toBe(false);
    const { result } = run(null, { aborts: { activeBudgetAbort: block.close } });
    expect(signal?.aborted).toBe(true); // before any other step has answered
    expect(await result).toMatchObject({ approvals: 2, native: true, relay: "stopped" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("writes no line when every view closes, and a ledger that fails or hangs does not hold Stop", async () => {
    const clean = run(null);
    await clean.result;
    expect(clean.settle).not.toHaveBeenCalled();
    const aborts = { activeBudgetAbort: () => { throw new Error("view gone"); } };
    for (const settle of [async () => { throw new Error("disk full"); }, () => { throw new Error("no host"); }, () => new Promise<void>(() => {})]) {
      expect(await run(null, { aborts, settle }).result).toMatchObject({ approvals: 2, native: true, relay: "stopped" });
    }
  });

  it("the rest of Stop still runs when the browser's reset or the fence of the native dialog fails", async () => {
    const thrown = () => { throw new Error("gone"); };
    for (const opts of [{ aborts: { activeBrowserReset: thrown } }, { dispatch: thrown }, { dispatch: async () => thrown() }] as Opts[]) {
      const { order, ctx, result } = run(async () => ({ kind: "stopped", runs: 1, approvals: 0 }), opts);
      const said = await result;
      expect(said).toMatchObject({ approvals: 2, native: true, relay: "stopped", daemon: { kind: "stopped", runs: 1 } });
      if (opts.dispatch) expect(said).toMatchObject({ compare: "unknown" });
      expect(order).toEqual(expect.arrayContaining(["native", "daemon(flag on)", "relay"]));
      expect(ctx.stopsRunning).toBe(0);
    }
  });

  const ABORTS = ["activeReceiptAbort", "activeRoomAbort", "activeProfileAbort", "activeWebhookAbort", "activeBudgetAbort", "activeUsageAbort", "activeLibraryAbort"];
  it.each(ABORTS)("everything else still runs when %s throws", async name => {
    const failing = vi.fn(() => { throw new Error("view gone"); });
    const { order, ctx, settle, result } = run(async () => ({ kind: "stopped", runs: 1, approvals: 0 }), { aborts: { [name]: failing } });
    expect(await result).toMatchObject({ approvals: 2, native: true, relay: "stopped", daemon: { kind: "stopped", runs: 1 } });
    expect(failing).toHaveBeenCalledOnce();
    expect(settle.mock.calls).toEqual([["stop.view", "error"]]); // one line, and nothing of the error in it
    for (const other of [...ABORTS.filter(a => a !== name), "activeBrowserReset"]) expect(ctx[other], other).toHaveBeenCalledOnce();
    expect(order).toEqual(["approvals", "fence", "native", "phone:stop:info", "daemon(flag on)", "phone:stop:info", "relay"]);
    expect(ctx.stopsRunning).toBe(0);
  });
});
