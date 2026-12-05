import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopDaemonWork, settleWithin, STOP_STEP_TIMEOUT_MS } from "../hard-stop";
import type { DaemonStopOutcome } from "../daemon-client";

// BRA-231 PR-3: the ACTUAL killEverything of ui.ts (extracted like companion-ui.test.ts does) runs the daemon step
// between the native fence and the relay teardown; the phone is told before and after the daemon step.
// BRA-260 review: every call of the stop has a time limit, and overlapping stops share one "in progress" counter.

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "killEverything")!;
const compiled = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

afterEach(() => { vi.useRealTimers(); });

interface Opts { phone?: boolean; audit?: () => Promise<never>; invalidate?: () => Promise<void>; relay?: () => Promise<void>; browser?: () => Promise<unknown> }
function run(daemon: (() => Promise<DaemonStopOutcome>) | null, opts: Opts = {}) {
  const order: string[] = [];
  const ctx: Record<string, unknown> = {
    settleAllApprovals: () => { order.push("approvals"); return 2; },
    activeDispatchStopper: () => { order.push("fence"); },
    activeRelayStopper: opts.relay ?? (async () => { order.push("relay"); }),
    stopsRunning: 0,
    activeDaemonStopper: daemon && (async () => { order.push((ctx.stopsRunning as number) > 0 ? "daemon(flag on)" : "daemon(flag OFF)"); return daemon(); }),
    activeAuditSender: opts.phone === false ? null : opts.audit ?? (async (text: string) => { order.push(`phone:${text.split(":")[0]}:${text.includes("WARNING") ? "warn" : "info"}`); }),
    stopDaemonWork, settleWithin, STOP_STEP_TIMEOUT_MS,
    setTimeout: (...a: Parameters<typeof setTimeout>) => setTimeout(...a), clearTimeout: (...a: Parameters<typeof clearTimeout>) => clearTimeout(...a),
    Date, Promise,
    globalThis: opts.browser ? { __TAURI__: { core: { invoke: async () => { order.push("browser"); return opts.browser!(); } } } } : {},
  };
  const killEverything = runInNewContext(`${compiled}\nkillEverything`, ctx) as (gov: { invalidate(): Promise<void> }) => Promise<{ approvals: number; native: boolean; relay: string; daemon: DaemonStopOutcome }>;
  const start = () => killEverything({ invalidate: opts.invalidate ?? (async () => { order.push("native"); }) });
  return { order, ctx, start, result: start() };
}

describe("killEverything + daemon (actual ui.ts function)", () => {
  it("rejects approvals, fences the native dialog, tells the phone, stops the daemon, tells the phone the result, THEN tears the relay down", async () => {
    const { order, ctx, result } = run(async () => ({ kind: "stopped", runs: 3, approvals: 1 }));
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

  it("negative (BRA-260 review a): a phone teardown that never returns is reported as 'failed' after the limit, and the browser step still runs", async () => {
    vi.useFakeTimers();
    const { order, result } = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { relay: () => new Promise<void>(() => {}), browser: async () => undefined });
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    expect(await result).toMatchObject({ relay: "failed" });
    expect(order.at(-1)).toBe("browser");
  });

  it("negative (BRA-260 review a): a browser disconnect that never returns does not hold Stop; worst case is bounded", async () => {
    vi.useFakeTimers();
    const { ctx, result } = run(async () => ({ kind: "stopped", runs: 0, approvals: 0 }), { browser: () => new Promise<unknown>(() => {}) });
    await vi.advanceTimersByTimeAsync(STOP_STEP_TIMEOUT_MS + 100);
    expect(await result).toMatchObject({ daemon: { kind: "stopped" } });
    expect(ctx.stopsRunning).toBe(0);
  });

  it("the worst case is measured, not added up: with EVERY step hanging (native, both phone lines, daemon, relay, browser) Stop still ends within 25 s of virtual time", async () => {
    vi.useFakeTimers();
    const never = () => new Promise<never>(() => {});
    const { ctx, result } = run(never, { invalidate: never, relay: never, browser: never, audit: never });
    let settled = false;
    void result.then(() => { settled = true; });
    const t0 = Date.now();
    while (!settled && Date.now() - t0 < 60_000) await vi.advanceTimersByTimeAsync(100);
    const elapsed = Date.now() - t0;
    expect(settled).toBe(true);
    expect(elapsed).toBeLessThanOrEqual(25_000);
    // 4 s native + 1.5 s phone + 8 s daemon + 1.5 s phone + 4 s relay + 4 s browser = 23 s: a step that lost its limit would show here
    expect(elapsed).toBeGreaterThanOrEqual(23_000);
    expect(ctx.stopsRunning).toBe(0);
  });
});
