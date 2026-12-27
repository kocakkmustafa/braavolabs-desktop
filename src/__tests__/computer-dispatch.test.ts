import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import vectors from "./fixtures/dispatch-proof.v2.json";
import { createDispatchTurn, nativeDispatchPort, REFUSALS, refusalOf, ticketFor, type Released } from "../computer-dispatch";
import { COVERED } from "../computer";
import { createHandoff } from "../computer-handoff";

// The platform's own vector of a typed text. Its window is widened here: only the shape counts in the webview.
const typed = vectors.accepted.find((c) => c.name.startsWith("type"))!.work;
const vector = { work: { ...typed, proof: { ...typed.proof, expiresAtMs: typed.proof.issuedAtMs + 60_000 } } };
// A text is approved by the grant that shows it.
const [approvalId, actionHash] = [typed.grant.approvalId, `v1:${typed.effectHash}`];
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
  it("takes the approval of a click from the click, and of the rest from the grant that shows them", () => {
    const signed = (op: string) => vectors.accepted.find((c) => c.work.step.input.op === op)!.work;
    const click = signed("click"), key = signed("key");
    const at2 = { ...at, now: vectors.nowMs, received: vectors.nowMs };
    expect(ticketFor(released(click), at2)).toMatchObject({ approvalId: click.step.input.approvalId, original: { actionHash: click.step.input.actionHash } });
    expect(ticketFor(released(key), at2)).toMatchObject({ approvalId: key.grant.approvalId, original: { actionHash: `v1:${key.effectHash}` } });
    expect(ticketFor(released({ ...click, step: { input: { ...click.step.input, approvalId: null, actionHash: null } } }), at2)).toBeNull();
    expect(ticketFor(released(work((w) => { w.step.input.approvalId = "p16_own"; w.step.input.actionHash = "v1:x"; })), at)).toBeNull();
    expect(ticketFor(released(work((w) => { delete w.grant; })), at)).toBeNull();
  });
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
  const STEP = { runId: "r", stepId: "s", app: "com.apple.Notes", op: "click", step: "Write" };
  const signal = () => new AbortController();
  it("names only the control session and the step as it was shown, and passes the answer on", async () => {
    const answer = released();
    const invoke = vi.fn(async () => answer);
    expect(await nativeDispatchPort(invoke).next("ctl", STEP, signal().signal)).toBe(answer);
    expect(invoke.mock.calls).toEqual([["computer_executor_next", { controlId: "ctl", step: STEP }]]);
  });
  it("names the background only when the step was started in it", async () => {
    const invoke = vi.fn(async () => released());
    await nativeDispatchPort(invoke).next("ctl", { ...STEP, background: true }, signal().signal);
    expect(invoke.mock.calls).toEqual([["computer_executor_next", { controlId: "ctl", step: { ...STEP, background: true } }]]);
  });
  it("reads a native refusal as nothing released", async () => {
    const invoke = vi.fn(async () => { throw new Error("no platform dispatch key is pinned in this build"); });
    expect(await nativeDispatchPort(invoke).next("ctl", STEP, signal().signal)).toBeNull();
  });
  it("says why nothing was released, and only for a text native really has", async () => {
    // The production part of every native file that can refuse a step.
    const dir = new URL("../../src-tauri/src/", import.meta.url);
    const files = ["computer_dispatch.rs", "computer_executor.rs", "computer_review.rs", "api_proxy/owner/enroll.rs", "computer_look/app.rs", ...readdirSync(new URL("computer_executor/", dir)).filter((f) => f.endsWith(".rs") && f !== "tests.rs").map((f) => `computer_executor/${f}`)];
    const native = files.map((f) => readFileSync(new URL(f, dir), "utf8").split(/#\[cfg\(test\)\]\n(?:pub\(crate\) )?mod /)[0]).join("\n");
    for (const [words, why] of REFUSALS) {
      expect(native, words).toContain(`"${words}"`);
      const refused = vi.fn();
      await nativeDispatchPort(async () => { throw words; }).next("ctl", STEP, signal().signal, refused);
      expect(refused.mock.calls).toEqual([[why]]);
    }
    expect(refusalOf(new Error("bad dispatch signature"))).toBe("refused");
    expect(refusalOf("not stopped")).toBe("refused");
    expect(refusalOf(`${COVERED}: macOS would give the click to another one`)).toBe("covered");
  });
  describe("a click an agent asked for", () => {
    const look = { ...STEP, op: "look" };
    const click = { runId: "r", stepId: "s2", task: "T", step: "Write", app: STEP.app, op: "click" };
    const asking = (lists: unknown[], at: unknown = { app: STEP.app, x: 3, y: 4 }, asked: Parameters<ReturnType<typeof nativeDispatchPort>["look"]>[1] = look, listen?: Parameters<typeof nativeDispatchPort>[1], readRun?: Parameters<typeof nativeDispatchPort>[2]) => {
      const names: string[] = [], point = vi.fn(), refused = vi.fn(), seen = vi.fn(), active = signal();
      const port = nativeDispatchPort(async (cmd, args) => {
        names.push(cmd);
        if (cmd === "computer_executor_look") { expect(args).toEqual({ controlId: "ctl", step: asked }); if (at instanceof Error) throw at; return at; }
        if (cmd === "computer_executor_offers") { const next = lists.length > 1 ? lists.shift() : lists[0]; if (next instanceof Error) throw next; return next; }
        return undefined;
      }, listen, readRun);
      return { names, point, refused, seen, active, look: () => port.look("ctl", asked, active.signal, refused, point, seen) };
    };
    afterEach(() => { vi.useRealTimers(); });
    it("shows the point and waits for the click of the same run, whatever else the list says", async () => {
      vi.useFakeTimers();
      const f = asking([new Error("the server did not answer"), "x", [{ ...click, runId: "other" }, { ...click, app: "a.b" }, { ...click, op: "type" }, { ...click, stepId: "s" }], [click]]);
      const got = f.look();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await got).toEqual({ ...STEP, stepId: "s2" });
      expect(f.point.mock.calls).toEqual([[{ app: STEP.app, x: 3, y: 4 }]]);
      expect(f.names).toEqual(["computer_executor_look", ...Array(4).fill("computer_executor_offers")]);
      expect(f.refused).not.toHaveBeenCalled();
    });
    it("in the background the click that follows is a background click too", async () => {
      const f = asking([[click]], undefined, { ...look, background: true });
      expect(await f.look()).toEqual({ ...STEP, stepId: "s2", background: true });
    });
    it("says when the phone has the picture, and listens no longer than the look", async () => {
      let on: () => void = () => undefined;
      const quiet = vi.fn(), names: string[] = [];
      const f = asking([[click]], undefined, look, async (name, handler) => { names.push(name); on = () => handler({ payload: null }); return quiet; });
      const got = f.look();
      await vi.waitFor(() => expect(names).toEqual(["computer-picture-sent"]));
      expect(f.seen).not.toHaveBeenCalled();
      on();
      expect(f.seen).toHaveBeenCalledOnce();
      await got;
      expect(quiet).toHaveBeenCalledOnce();
    });
    it("a window that hears no events still asks: native waits for the picture itself", async () => {
      const f = asking([[click]], undefined, look, async () => { throw new Error("no events"); });
      expect(await f.look()).toMatchObject({ stepId: "s2" });
      expect(f.seen).not.toHaveBeenCalled();
    });
    it("keeps the outside program on the look and on the click that follows", async () => {
      const externalSource = { kind: "sdk", label: "Agent SDK" } as const;
      const invoke = vi.fn(async (cmd: string, _args?: Record<string, unknown>) => (cmd === "computer_executor_look" ? { app: STEP.app, x: 3, y: 4 } : [click]));
      const next = await nativeDispatchPort(invoke).look("ctl", { ...look, externalSource }, signal().signal);
      expect(next).toEqual({ ...STEP, stepId: "s2", externalSource });
      expect(invoke.mock.calls[0]?.[1]).toEqual({ controlId: "ctl", step: look, externalSource });
      await nativeDispatchPort(invoke).next("ctl", next!, signal().signal);
      expect(invoke.mock.calls.at(-1)?.[1]).toEqual({ controlId: "ctl", step: { ...STEP, stepId: "s2" }, externalSource });
    });
    it("ends with the picture when no click follows", async () => {
      vi.useFakeTimers();
      const f = asking([[]]);
      const got = f.look();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await got).toBeNull();
      expect(f.refused.mock.calls).toEqual([["expired"]]);
      expect(f.names.at(-1)).toBe("computer_executor_stop");
      expect(vi.getTimerCount()).toBe(0);
    });
    it("only the user's Stop ends a yes to an agent's looks", async () => {
      vi.useFakeTimers();
      const calls: unknown[][] = [];
      const invoke = async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "computer_executor_stop") { calls.push(args ? [args] : []); return undefined; }
        return cmd === "computer_executor_look" ? { app: STEP.app, x: 3, y: 4 } : [];
      };
      const over = nativeDispatchPort(invoke).look("ctl", look, signal().signal);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await over).toBeNull();
      expect(calls).toEqual([[{ onlyStep: true }]]);
      const active = new AbortController();
      const stopped = nativeDispatchPort(invoke).look("ctl", look, active.signal);
      await vi.advanceTimersByTimeAsync(1_500);
      active.abort();
      expect(await stopped).toBeNull();
      expect(calls.slice(1)).toEqual([[]]);
    });
    it("a no on the phone ends the wait at once", async () => {
      vi.useFakeTimers();
      const answers: unknown[] = [{ id: "r", status: "RUNNING" }, { id: "other", status: "CANCELLED" }, { id: "r", status: "CANCELLED" }];
      const readRun = vi.fn(async (_id: string, _signal: AbortSignal) => answers.shift());
      const f = asking([[]], undefined, look, undefined, readRun);
      const got = f.look();
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await got).toBeNull();
      expect(f.refused.mock.calls).toEqual([["expired"]]);
      expect(f.names.at(-1)).toBe("computer_executor_stop");
      expect(readRun.mock.calls.map(c => c[0])).toEqual(["r", "r", "r"]);
      expect(vi.getTimerCount()).toBe(0);
    });
    it.each(["silent", "failing"])("a %s run answer holds nothing up", async how => {
      vi.useFakeTimers();
      const signals: AbortSignal[] = [];
      const f = asking([[], [], [click]], undefined, look, undefined, (_id, s) => { signals.push(s); return how === "silent" ? new Promise(() => undefined) : Promise.reject(new Error("offline")); });
      const got = f.look();
      await vi.advanceTimersByTimeAsync(2_100);
      expect(await got).toMatchObject({ stepId: "s2" });
      expect(signals).toHaveLength(how === "silent" ? 1 : 3);
      expect(signals.every(s => s.aborted)).toBe(true);
    });
    it("Stop ends the wait at once", async () => {
      vi.useFakeTimers();
      const f = asking([[]]);
      const got = f.look();
      await vi.advanceTimersByTimeAsync(1_500);
      f.active.abort();
      expect(await got).toBeNull();
      expect(f.names.at(-1)).toBe("computer_executor_stop");
      expect(vi.getTimerCount()).toBe(0);
    });
    it.each([[new Error("there is no fresh picture of the app"), "noPicture"], [new Error("the window or the field changed since the approval"), "moved"], [{ x: 3 }, "refused"]])("says why nothing was asked: %s", async (at, why) => {
      const f = asking([[click]], at);
      expect(await f.look()).toBeNull();
      expect(f.refused.mock.calls).toEqual([[why]]);
      expect(f.point).not.toHaveBeenCalled();
      expect(f.names).toEqual(["computer_executor_look", "computer_executor_stop"]);
    });
  });
  const review = { kind: "computer.input.v1", app: STEP.app, op: "type", value: "Milk", x: null, y: null, target: { appName: "Notes", windowId: 3, windowTitle: "List", field: { role: "text area", label: "" } } };
  const typing = { ...STEP, op: "type" };
  /** Native tells the window what the phone was asked, then hands the work over. */
  const reading = (events: unknown[]) => {
    const names: string[] = [], quiet = vi.fn(), shown = vi.fn(), refused = vi.fn();
    let on: (e: { payload: unknown }) => void = () => undefined;
    const port = nativeDispatchPort(async (cmd) => {
      names.push(cmd);
      if (cmd === "computer_executor_next") { for (const payload of events) on({ payload }); return released(); }
      return undefined;
    }, async (_name, handler) => { on = handler; return quiet; });
    return { names, quiet, shown, refused, next: (show: ((r: unknown) => void) | undefined = shown) => port.next("ctl", typing, signal().signal, refused, show) };
  };
  it("shows once what the phone was asked, and only then passes the work on", async () => {
    const f = reading([review, { ...review, value: "Beer" }]);
    expect(await f.next()).toMatchObject({ connectionId: "link" });
    expect(f.shown.mock.calls).toEqual([[review]]);
    expect(f.quiet).toHaveBeenCalledOnce();
    expect(f.refused).not.toHaveBeenCalled();
  });
  it.each<[string, unknown[]]>([
    ["nothing came", []], ["another app", [{ ...review, app: "a.b" }]], ["another kind", [{ ...review, op: "key" }]],
    ["a part it does not know", [{ ...review, cut: 5 }]], ["no text", [{ ...review, value: "" }]], ["another version", [{ ...review, kind: "computer.input.v2" }]],
  ])("drops the work of a text it could not show: %s", async (_name, events) => {
    const f = reading(events);
    expect(await f.next()).toBeNull();
    expect(f.names).toEqual(["computer_executor_next", "computer_executor_stop"]);
    expect(f.refused.mock.calls).toEqual([["unshown"]]);
    expect(f.quiet).toHaveBeenCalledOnce();
  });
  it("drops the work when the screen could not draw it", async () => {
    const f = reading([review]);
    await expect(f.next(() => { throw new Error("no screen"); })).resolves.toBeNull();
    expect(f.names).toContain("computer_executor_stop");
  });
  it("claims nothing for a text when this window hears no events or has no place to show it", async () => {
    const invoke = vi.fn(), refused = vi.fn();
    expect(await nativeDispatchPort(invoke).next("ctl", typing, signal().signal, refused, vi.fn())).toBeNull();
    expect(await nativeDispatchPort(invoke, async () => () => undefined).next("ctl", typing, signal().signal, refused)).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(refused.mock.calls).toEqual([["unshown"], ["unshown"]]);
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
    const pending = port.next("ctl", STEP, cancel.signal);
    cancel.abort();
    expect(await pending).toBeNull();
    expect(await port.next("ctl", STEP, cancel.signal)).toBeNull();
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

describe("a text that takes longer than its approval (BIL-02 f)", () => {
  const typing = (takes: number, session: number, current = () => true) => {
    vi.useFakeTimers({ now });
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd !== "computer_effect_apply") return undefined;
      await new Promise((r) => setTimeout(r, takes));
      return { approvalId, actionHash, applied: true, outcome: "applied" };
    });
    const host = createDispatchTurn({ released: released(work(), { startWithinMs: 15_000 }), invoke, controlId: "ctl", bundleId: at.bundleId, signal: new AbortController().signal, now: Date.now });
    const handoff = createHandoff(Date.now);
    return { handoff, done: handoff.supervise("ctl", at.bundleId, session, current, host) };
  };
  afterEach(() => { vi.useRealTimers(); });
  it("is done when it was typed whole", async () => {
    const f = typing(70_000, 600_000);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await f.done).toBe("applied");
  });
  it("is not known after Stop, at the end of the control session, or when the pane has changed", async () => {
    const stopped = typing(70_000, 600_000);
    await vi.advanceTimersByTimeAsync(20_000);
    stopped.handoff.cancel();
    expect(await stopped.done).toBe("unconfirmed");
    vi.useRealTimers();
    const ended = typing(70_000, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await ended.done).toBe("unconfirmed");
    vi.useRealTimers();
    let here = true;
    const moved = typing(70_000, 600_000, () => here);
    await vi.advanceTimersByTimeAsync(20_000);
    here = false;
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await moved.done).toBe("unconfirmed");
  });
});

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
  it.each([["the window or the field changed since the approval", "moved"], ["a password field has the focus", "password"], [undefined, "refused"], ["something new", "refused"]])(
    "passes on why nothing was sent: %s", async (why, said) => {
      const nothingSent = vi.fn();
      await turn({ settle: answer({ why }), nothingSent }).run();
      expect(nothingSent).toHaveBeenCalledWith(said);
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
