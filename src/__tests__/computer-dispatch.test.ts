import { describe, expect, it, vi } from "vitest";
import vector from "./fixtures/dispatch-proof.json";
import { createDispatchTurn, ticketFor, type DispatchPort } from "../computer-dispatch";
import { createHandoff } from "../computer-handoff";

const now = vector.work.proof.issuedAtMs + 1000;
const at = { controlId: "ctl", bundleId: "com.apple.Notes", computerId: vector.work.computerId, connectionId: "link", now, elapsedMs: 0 };
type Work = Record<string, unknown> & { step: { input: Record<string, unknown> } };
const work = (edit: (w: Work) => void = () => undefined) => {
  const w = structuredClone(vector.work) as unknown as Work;
  edit(w);
  return w;
};

describe("ticketFor", () => {
  it("binds approval, action, app, connection and the exact effect", () => {
    const w = work();
    const t = ticketFor(w, at);
    expect(t).toMatchObject({
      approvalId: "ap1", original: { actionHash: "a".repeat(64) }, effectId: w.effectId,
      step: { computerSessionId: "ctl", bundleId: "com.apple.Notes", assignment: { connectionId: "link" }, capturedAtMs: now, expiresAtMs: now + 59_000 },
      effect: { op: "type", x: undefined, y: undefined, value: vector.work.step.input.value },
    });
    expect(t?.work).toBe(w);
  });
  it.each<[string, (w: Work) => void]>([
    ["another computer", (w) => { w.computerId = "x"; }],
    ["another app", (w) => { w.step.input.app = "com.apple.Mail"; }],
    ["another kind of step", (w) => { w.step.input.kind = "shell"; }],
    ["an unsupported op", (w) => { w.step.input.op = "screenshot"; }],
    ["a fractional point", (w) => { w.step.input.x = 1.5; }],
    ["an extra field", (w) => { w.step.input.selector = "#x"; }],
    ["a missing null", (w) => { delete w.step.input.x; }],
    ["no signature", (w) => { delete w.proof; }],
    ["an already settled effect", (w) => { w.status = "settled"; }],
    ["an expired proof", (w) => { w.proof = { ...vector.work.proof, expiresAtMs: now }; }],
    ["a used-up grant window", (w) => { w.grant = { startWithinMs: 0 }; }],
  ])("refuses %s", (_name, edit) => expect(ticketFor(work(edit), at)).toBeNull());
  it.each([null, undefined, "", 204, {}])("refuses %s as work", (w) => expect(ticketFor(w, at)).toBeNull());
  it("counts the grant window from when the read was sent, and never exceeds 60 s", () => {
    const granted = work((w) => { w.grant = { startWithinMs: 5000 }; });
    expect(ticketFor(granted, { ...at, elapsedMs: 1500 })?.step.expiresAtMs).toBe(now + 3500);
    expect(ticketFor(granted, { ...at, elapsedMs: 5000 })).toBeNull();
    const long = work((w) => { w.proof = { ...vector.work.proof, expiresAtMs: now + 999_000 }; });
    expect(ticketFor(long, at)?.step.expiresAtMs).toBe(now + 60_000);
  });
});

function turn(opts: { work?: unknown; arm?: Error; settle?: unknown; apply?: Error; onArm?: () => void; onApply?: () => void } = {}) {
  const calls: Array<[string, { input?: Record<string, unknown> } | undefined]> = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args as { input?: Record<string, unknown> }]);
    if (cmd === "computer_effect_arm") { opts.onArm?.(); if (opts.arm) throw opts.arm; }
    if (cmd === "computer_effect_apply") {
      opts.onApply?.();
      if (opts.apply) throw opts.apply;
      return opts.settle ?? { approvalId: "ap1", actionHash: "a".repeat(64), applied: true, outcome: "applied" };
    }
    return undefined;
  });
  const settle = vi.fn(async () => undefined);
  const port: DispatchPort = { computerId: at.computerId, connectionId: "link", next: vi.fn(async () => ("work" in opts ? opts.work : work())), settle };
  const parent = new AbortController();
  const host = createDispatchTurn({ port, invoke, controlId: "ctl", bundleId: at.bundleId, signal: parent.signal, now: () => now, clock: () => 0 });
  const run = () => createHandoff(() => now).supervise("ctl", at.bundleId, 60_000, () => true, host);
  return { run, calls, settle, port, parent, names: () => calls.map(([n]) => n) };
}
const answer = (over: object) => ({ approvalId: "ap1", actionHash: "a".repeat(64), applied: false, outcome: "failed", ...over });

describe("one dispatched turn (fake host)", () => {
  it("hands native the untouched signed work, applies once and settles succeeded", async () => {
    const f = turn();
    expect(await f.run()).toBe("applied");
    expect(f.names()).toEqual(["computer_effect_arm", "computer_effect_apply"]);
    const [arm, apply] = f.calls.map(([, a]) => a?.input);
    expect(arm).toMatchObject({ approvalId: "ap1", controlId: "ctl", app: "com.apple.Notes", op: "type", value: vector.work.step.input.value, ttlMs: 59_000, dispatch: vector.work });
    expect(apply).not.toHaveProperty("dispatch");
    expect(f.settle.mock.calls).toEqual([[vector.work.effectId, "succeeded"]]);
  });
  it("sends and settles nothing when native refuses the dispatch", async () => {
    const f = turn({ arm: new Error("bad dispatch signature") });
    expect(await f.run()).toBe("denied");
    expect(f.names()).toEqual(["computer_effect_arm"]);
    expect(f.settle).not.toHaveBeenCalled();
  });
  it.each([[null], [work((w) => { w.computerId = "x"; })]])("never asks native without released work for this computer", async (w) => {
    const f = turn({ work: w });
    expect(await f.run()).toBe("denied");
    expect(f.names()).toEqual([]);
  });
  it.each<[string, Parameters<typeof turn>[0], unknown[]]>([
    ["failed", { settle: answer({}) }, [[vector.work.effectId, "failed"]]],
    ["uncertain", { settle: answer({ outcome: "uncertain" }) }, []],
    ["an answer about another approval", { settle: answer({ approvalId: "x", applied: true, outcome: "applied" }) }, []],
    ["an attempt that was too late", { settle: answer({ outcome: "denied" }) }, []],
    ["a contradictory answer", { settle: answer({ applied: true }) }, []],
    ["a lost answer", { apply: new Error("lost") }, []],
  ])("settles %s honestly and never tries again", async (_name, opts, want) => {
    const f = turn(opts);
    expect(await f.run()).toBe("unconfirmed");
    expect(f.names().filter((n) => n === "computer_effect_apply")).toHaveLength(1);
    expect(f.settle.mock.calls).toEqual(want);
  });
  it("sends nothing when the turn ends while the work is read", async () => {
    const f = turn();
    vi.mocked(f.port.next).mockImplementationOnce(async () => { f.parent.abort(); return work(); });
    expect(await f.run()).toBe("denied");
    await new Promise((r) => setTimeout(r, 0));
    expect(f.names()).toEqual([]);
    expect(f.settle).not.toHaveBeenCalled();
  });
  it("disarms when the turn ends while native checks the dispatch", async () => {
    const f = turn({ onArm: () => f.parent.abort() });
    expect(await f.run()).toBe("denied");
    await new Promise((r) => setTimeout(r, 0));
    expect(f.names()).toEqual(["computer_effect_arm", "computer_effect_disarm"]);
    expect(f.settle).not.toHaveBeenCalled();
  });
  it("an effect that finished after Stop is unconfirmed here but settled as it happened", async () => {
    const f = turn({ onApply: () => f.parent.abort() });
    expect(await f.run()).toBe("unconfirmed");
    await new Promise((r) => setTimeout(r, 0));
    expect(f.settle.mock.calls).toEqual([[vector.work.effectId, "succeeded"]]);
  });
  it("a failing settlement does not turn an applied effect into a retry", async () => {
    const f = turn();
    f.settle.mockImplementationOnce(() => { throw new Error("offline"); });
    expect(await f.run()).toBe("applied");
  });
});
