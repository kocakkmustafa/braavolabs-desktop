import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import vectors from "./fixtures/dispatch-proof.v2.json";
import { createDispatchTurn, nativeDispatchPort, REFUSALS, refusalOf, ticketFor, type Released } from "../computer-dispatch";
import { createHandoff } from "../computer-handoff";

// The platform's own vector of a typed text. Its window is widened here: only the shape counts in the webview.
const typed = vectors.accepted.find((c) => c.name.startsWith("type"))!.work;
const vector = { work: { ...typed, proof: { ...typed.proof, expiresAtMs: typed.proof.issuedAtMs + 60_000 } } };
const { approvalId, actionHash } = typed.step.input;
const now = vector.work.proof.issuedAtMs + 1000;
const at = { controlId: "ctl", bundleId: "com.apple.Notes", now, received: now };
type Work = Record<string, unknown> & { step: { input: Record<string, unknown> } };
const work = (edit: (w: Work) => void = () => undefined) => {
  const w = structuredClone(vector.work) as unknown as Work;
  edit(w);
  return w;
};

const released = (w: unknown = work(), over: Partial<Released> = {}): Released => ({ computerId: vector.work.computerId, connectionId: "link", startWithinMs: 60_000, work: w, ...over });

describe("ticketFor", () => {
  it("binds approval, action, app, connection and the exact effect", () => {
    const w = work();
    const t = ticketFor(released(w), at);
    expect(t).toMatchObject({
      approvalId, original: { actionHash }, effectId: w.effectId,
      step: { computerSessionId: "ctl", bundleId: "com.apple.Notes", assignment: { connectionId: "link" }, capturedAtMs: now, expiresAtMs: now + 59_000 },
      effect: { op: "type", x: undefined, y: undefined, value: vector.work.step.input.value },
    });
  });
  it.each<[string, (w: Work) => void]>([
    ["another computer", (w) => { w.computerId = "x"; }],
    ["another app", (w) => { w.step.input.app = "com.apple.Mail"; }],
    ["another kind of step", (w) => { w.step.input.kind = "shell"; }],
    ["an unsupported op", (w) => { w.step.input.op = "screenshot"; }],
    ["a fractional point", (w) => { w.step.input.x = 1.5; }],
    ["an extra field", (w) => { w.step.input.selector = "#x"; }],
    ["a missing null", (w) => { delete w.step.input.x; }],
    ["the step of version 1", (w) => { delete w.step.input.v; delete w.step.input.pngSha256; }],
    ["a step of another version", (w) => { w.step.input.v = 3; }],
    ["a picture that is no hash", (w) => { w.step.input.pngSha256 = "x"; }],
    ["a proof of version 1", (w) => { const { version: _, ...old } = vector.work.proof; w.proof = old; }],
    ["no signature", (w) => { delete w.proof; }],
    ["an already settled effect", (w) => { w.status = "settled"; }],
    ["an expired proof", (w) => { w.proof = { ...vector.work.proof, expiresAtMs: now }; }],
  ])("refuses %s", (_name, edit) => expect(ticketFor(released(work(edit)), at)).toBeNull());
  it("reads every vector the platform signs", () => {
    for (const { name, work: w } of vectors.accepted) {
      expect(ticketFor(released(w), { ...at, now: vectors.nowMs, received: vectors.nowMs })?.effect.op, name).toBe(w.step.input.op);
    }
  });
  it.each([null, undefined, "", 204, {}])("refuses %s as work", (w) => expect(ticketFor({ ...released(), work: w }, at)).toBeNull());
  it("ends with what native says is left of the grant, and never exceeds 60 s", () => {
    expect(ticketFor(released(work(), { startWithinMs: 3500 }), at)?.step.expiresAtMs).toBe(now + 3500);
    expect(ticketFor(released(work(), { startWithinMs: 0 }), at)).toBeNull();
    const long = work((w) => { w.proof = { ...vector.work.proof, expiresAtMs: now + 999_000 }; });
    expect(ticketFor(released(long, { startWithinMs: 999_000 }), at)?.step.expiresAtMs).toBe(now + 60_000);
  });
});

describe("the native port", () => {
  const signal = () => new AbortController();
  it("names only the control session and the step, and passes the answer on", async () => {
    const answer = released();
    const invoke = vi.fn(async () => answer);
    expect(await nativeDispatchPort(invoke).next("ctl", { runId: "r", stepId: "s" }, signal().signal)).toBe(answer);
    expect(invoke.mock.calls).toEqual([["computer_executor_next", { controlId: "ctl", runId: "r", stepId: "s" }]]);
  });
  it("reads a native refusal as nothing released", async () => {
    const invoke = vi.fn(async () => { throw new Error("no platform dispatch key is pinned in this build"); });
    expect(await nativeDispatchPort(invoke).next("ctl", { runId: "r", stepId: "s" }, signal().signal)).toBeNull();
  });
  it("says why nothing was released, and only for a text native really has", async () => {
    // The production part of every native file that can refuse a step.
    const dir = new URL("../../src-tauri/src/", import.meta.url);
    const files = ["computer_dispatch.rs", "computer_executor.rs", "api_proxy/owner/enroll.rs", ...readdirSync(new URL("computer_executor/", dir)).filter((f) => f.endsWith(".rs") && f !== "tests.rs").map((f) => `computer_executor/${f}`)];
    const native = files.map((f) => readFileSync(new URL(f, dir), "utf8").split("#[cfg(test)]\nmod ")[0]).join("\n");
    for (const [words, why] of REFUSALS) {
      expect(native, words).toContain(`"${words}"`);
      const refused = vi.fn();
      await nativeDispatchPort(async () => { throw words; }).next("ctl", { runId: "r", stepId: "s" }, signal().signal, refused);
      expect(refused.mock.calls).toEqual([[why]]);
    }
    expect(refusalOf(new Error("bad dispatch signature"))).toBe("refused");
    expect(refusalOf("not stopped")).toBe("refused");
  });
  it("stops native when the wait is cancelled, and does not start when it already was", async () => {
    const cancel = signal();
    const names: string[] = [];
    let end = () => undefined as void;
    const port = nativeDispatchPort((cmd) => {
      names.push(cmd);
      if (cmd === "computer_executor_stop") { end(); return Promise.resolve(); }
      return new Promise((_, no) => { end = () => no(new Error("stopped")); });
    });
    const pending = port.next("ctl", { runId: "r", stepId: "s" }, cancel.signal);
    cancel.abort();
    expect(await pending).toBeNull();
    expect(await port.next("ctl", { runId: "r", stepId: "s" }, cancel.signal)).toBeNull();
    expect(names).toEqual(["computer_executor_next", "computer_executor_stop"]);
  });
});

it("a turn that starts a moment after the work arrived still applies, within the same window", async () => {
  let clock = now;
  const invoke = vi.fn(async (cmd: string, _args?: Record<string, unknown>) => (cmd === "computer_effect_apply" ? { approvalId, actionHash, applied: true, outcome: "applied" } : undefined));
  const host = createDispatchTurn({ released: released(work(), { startWithinMs: 5000 }), invoke, controlId: "ctl", bundleId: at.bundleId, signal: new AbortController().signal, now: () => clock++ });
  clock += 1000;
  expect(await createHandoff(() => clock++).supervise("ctl", at.bundleId, 60_000, () => true, host)).toBe("applied");
  const { ttlMs } = invoke.mock.calls[0][1]!.input as { ttlMs: number };
  expect(ttlMs).toBeGreaterThan(3900);
  expect(ttlMs).toBeLessThan(4000);
});

function turn(opts: { work?: unknown; arm?: Error; settle?: unknown; apply?: Error; onArm?: () => void; onApply?: () => void; nothingSent?: () => void } = {}) {
  const calls: Array<[string, { input?: Record<string, unknown> } | undefined]> = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args as { input?: Record<string, unknown> }]);
    if (cmd === "computer_effect_arm") { opts.onArm?.(); if (opts.arm) throw opts.arm; }
    if (cmd === "computer_effect_apply") {
      opts.onApply?.();
      if (opts.apply) throw opts.apply;
      return opts.settle ?? { approvalId, actionHash, applied: true, outcome: "applied" };
    }
    return undefined;
  });
  const parent = new AbortController();
  const host = createDispatchTurn({ released: released("work" in opts ? opts.work : work()), invoke, controlId: "ctl", bundleId: at.bundleId, signal: parent.signal, now: () => now, nothingSent: opts.nothingSent });
  const run = () => createHandoff(() => now).supervise("ctl", at.bundleId, 60_000, () => true, host);
  return { run, calls, parent, names: () => calls.map(([n]) => n) };
}
const answer = (over: object) => ({ approvalId, actionHash, applied: false, outcome: "failed", ...over });

describe("one dispatched turn (fake host)", () => {
  it("asks native for the exact effect, hands it no work of its own and applies once", async () => {
    const f = turn();
    expect(await f.run()).toBe("applied");
    expect(f.names()).toEqual(["computer_effect_arm", "computer_effect_apply"]);
    const [arm, apply] = f.calls.map(([, a]) => a?.input);
    expect(arm).toMatchObject({ approvalId, controlId: "ctl", app: "com.apple.Notes", op: "type", value: vector.work.step.input.value, ttlMs: 59_000 });
    expect(arm).not.toHaveProperty("dispatch");
    expect(apply).not.toHaveProperty("dispatch");
  });
  it("sends nothing when native refuses the dispatch", async () => {
    const f = turn({ arm: new Error("bad dispatch signature") });
    expect(await f.run()).toBe("denied");
    expect(f.names()).toEqual(["computer_effect_arm"]);
  });
  it.each([[null], [work((w) => { w.computerId = "x"; })]])("never asks native without released work for this computer", async (w) => {
    const f = turn({ work: w });
    expect(await f.run()).toBe("denied");
    expect(f.names()).toEqual([]);
  });
  it.each<[string, Parameters<typeof turn>[0]]>([
    ["failed", { settle: answer({}) }],
    ["uncertain", { settle: answer({ outcome: "uncertain" }) }],
    ["an answer about another approval", { settle: answer({ approvalId: "x", applied: true, outcome: "applied" }) }],
    ["an attempt that was too late", { settle: answer({ outcome: "denied" }) }],
    ["a contradictory answer", { settle: answer({ applied: true }) }],
    ["a lost answer", { apply: new Error("lost") }],
  ])("reports %s as unconfirmed and never tries again", async (_name, opts) => {
    const f = turn(opts);
    expect(await f.run()).toBe("unconfirmed");
    expect(f.names().filter((n) => n === "computer_effect_apply")).toHaveLength(1);
  });
  it.each<[string, Parameters<typeof turn>[0], number]>([
    ["failed", { settle: answer({}) }, 1],
    ["too late", { settle: answer({ outcome: "denied" }) }, 1],
    ["uncertain", { settle: answer({ outcome: "uncertain" }) }, 0],
    ["about another approval", { settle: answer({ approvalId: "x" }) }, 0],
    ["contradictory", { settle: answer({ applied: true }) }, 0],
    ["lost", { apply: new Error("lost") }, 0],
    ["applied", {}, 0],
  ])("says that nothing was sent only when native says so: %s", async (_name, opts, times) => {
    const nothingSent = vi.fn();
    await turn({ ...opts, nothingSent }).run();
    expect(nothingSent).toHaveBeenCalledTimes(times);
  });
  it("sends nothing when the turn ended before it began", async () => {
    const f = turn();
    f.parent.abort();
    expect(await f.run()).toBe("denied");
    await new Promise((r) => setTimeout(r, 0));
    expect(f.names()).toEqual([]);
  });
  it("disarms when the turn ends while native checks the dispatch", async () => {
    const f = turn({ onArm: () => f.parent.abort() });
    expect(await f.run()).toBe("denied");
    await new Promise((r) => setTimeout(r, 0));
    expect(f.names()).toEqual(["computer_effect_arm", "computer_effect_disarm"]);
  });
  it("an effect that finished after Stop is unconfirmed here", async () => {
    const f = turn({ onApply: () => f.parent.abort() });
    expect(await f.run()).toBe("unconfirmed");
  });
});
