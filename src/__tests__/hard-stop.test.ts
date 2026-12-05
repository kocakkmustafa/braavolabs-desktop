import { describe, expect, it, vi } from "vitest";
import { stopDaemonWork, daemonStopLine, daemonStopAudit, PHONE_AUDIT_TIMEOUT_MS } from "../hard-stop";
import type { DaemonStopOutcome } from "../daemon-client";

// BRA-231 PR-3: the desktop's Stop also stops the daemon, and the phone is told BEFORE the daemon step, then again with its result.

describe("stopDaemonWork", () => {
  it("tells the phone first, then stops the daemon, then tells the phone the result (order matters)", async () => {
    const order: string[] = [];
    const out = await stopDaemonWork({
      approvals: 2,
      stop: async () => { order.push("daemon"); return { kind: "stopped", runs: 3, approvals: 1 }; },
      audit: async text => { order.push(`audit:${text}`); },
    });
    expect(out).toEqual({ kind: "stopped", runs: 3, approvals: 1 });
    expect(order).toEqual([
      "audit:stop: pressed on this computer — 2 approval(s) rejected here; stopping the background daemon",
      "daemon",
      "audit:stop: daemon stopped 3 run(s) and 1 approval(s)",
    ]);
  });

  it("works with no daemon at all (no client outside the desktop shell) and still reports the phone line", async () => {
    const audit = vi.fn(async () => {});
    const out = await stopDaemonWork({ approvals: 0, stop: null, audit });
    expect(out).toEqual({ kind: "unsupported" });
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it("a phone line that fails or hangs never blocks the stop", async () => {
    vi.useFakeTimers();
    try {
      const stop = vi.fn(async (): Promise<DaemonStopOutcome> => ({ kind: "stopped", runs: 0, approvals: 0 }));
      const pending = stopDaemonWork({ approvals: 0, stop, audit: () => new Promise<void>(() => {}) });   // never answers
      await vi.advanceTimersByTimeAsync(PHONE_AUDIT_TIMEOUT_MS * 3);
      expect(await pending).toEqual({ kind: "stopped", runs: 0, approvals: 0 });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(await stopDaemonWork({ approvals: 0, stop, audit: async () => { throw new Error("relay down"); } })).toMatchObject({ kind: "stopped" });
    } finally { vi.useRealTimers(); }
  });

  it("a daemon step that throws (it should not) is reported as unreachable, not raised", async () => {
    const audit = vi.fn(async () => {});
    const out = await stopDaemonWork({ approvals: 0, stop: async () => { throw new Error("ipc gone"); }, audit });
    expect(out).toEqual({ kind: "unreachable", message: "ipc gone" });
  });

  it("the not-blocking warning reaches the phone too, marked as a warning", async () => {
    const lines: string[] = [];
    await stopDaemonWork({ approvals: 0, stop: async () => ({ kind: "not-blocking", message: "gate not saved; new work is NOT blocked" }), audit: async t => { lines.push(t); } });
    expect(lines.at(-1)).toBe("WARNING stop: gate not saved; new work is NOT blocked");
  });
});

describe("what the dialog says", () => {
  const cases: Array<[DaemonStopOutcome, string, string, Record<string, number> | undefined]> = [
    [{ kind: "stopped", runs: 2, approvals: 1 }, "✓", "kill.doneDaemon", { n: 3 }],
    [{ kind: "unsupported" }, "—", "kill.daemonUnsupported", undefined],
    [{ kind: "not-running" }, "—", "kill.daemonNotRunning", undefined],
    [{ kind: "not-blocking", message: "x" }, "!", "kill.daemonNotBlocking", undefined],
    [{ kind: "unreachable", message: "x" }, "!", "kill.daemonFailed", undefined],
  ];
  it.each(cases)("%j", (outcome, mark, key, params) => {
    expect(daemonStopLine(outcome)).toEqual({ mark, key, ...(params ? { params } : {}) });
  });
  it("every audit line is one short line with no daemon-internal detail beyond the daemon's own message", () => {
    for (const [outcome] of cases) expect(daemonStopAudit(outcome)).not.toContain("\n");
  });
});
