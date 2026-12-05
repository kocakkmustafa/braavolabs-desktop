import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { stopDaemonWork } from "../hard-stop";
import type { DaemonStopOutcome } from "../daemon-client";

// BRA-231 PR-3: the ACTUAL killEverything of ui.ts (extracted like companion-ui.test.ts does) runs the daemon step
// between the native fence and the relay teardown; the phone is told before and after the daemon step.

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "killEverything")!;
const compiled = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function run(daemon: (() => Promise<DaemonStopOutcome>) | null, opts: { phone?: boolean } = {}) {
  const order: string[] = [];
  const ctx: Record<string, unknown> = {
    settleAllApprovals: () => { order.push("approvals"); return 2; },
    activeDispatchStopper: () => { order.push("fence"); },
    activeRelayStopper: async () => { order.push("relay"); },
    stopInProgress: false,
    activeDaemonStopper: daemon && (async () => { order.push(ctx.stopInProgress ? "daemon(flag on)" : "daemon(flag OFF)"); return daemon(); }),
    activeAuditSender: opts.phone === false ? null : async (text: string) => { order.push(`phone:${text.split(":")[0]}:${text.includes("WARNING") ? "warn" : "info"}`); },
    stopDaemonWork, globalThis: {},
  };
  const killEverything = runInNewContext(`${compiled}\nkillEverything`, ctx) as (gov: { invalidate(): Promise<void> }) => Promise<{ approvals: number; native: boolean; relay: string; daemon: DaemonStopOutcome }>;
  return { order, ctx, result: killEverything({ invalidate: async () => { order.push("native"); } }) };
}

describe("killEverything + daemon (actual ui.ts function)", () => {
  it("rejects approvals, fences the native dialog, tells the phone, stops the daemon, tells the phone the result, THEN tears the relay down", async () => {
    const { order, ctx, result } = run(async () => ({ kind: "stopped", runs: 3, approvals: 1 }));
    expect(ctx.stopInProgress).toBe(true);                                    // set before the first await: the phone is refused from the first moment
    expect(await result).toMatchObject({ approvals: 2, native: true, relay: "stopped", daemon: { kind: "stopped", runs: 3, approvals: 1 } });
    expect(ctx.stopInProgress).toBe(false);                                   // and released when the stop is over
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
});
