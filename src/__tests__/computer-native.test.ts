import { describe, expect, it, vi } from "vitest";
import { createHandoff, type Target, type Ticket } from "../computer-handoff";
import { createNativeSupervisor, type NativeEffect } from "../computer-native";

const now = 1_000_000;
const target: Target = { computerSessionId: "ctl", bundleId: "com.apple.Notes", connectionId: "link" };
const ticket = (over: Partial<Ticket["step"]> = {}): Ticket => ({
  approvalId: "ap1",
  original: { actionHash: "h1" },
  step: { ...target, assignment: { connectionId: "link" }, capturedAtMs: now, expiresAtMs: now + 30_000, ...over },
});
const proof = { confirmed: true as const, approvalId: "ap1", actionHash: "h1", connectionId: "link" };

function setup(opts: { verify?: unknown; effect?: NativeEffect | null; settle?: unknown } = {}) {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    if (cmd === "computer_effect_apply") return "settle" in opts ? opts.settle : { approvalId: "ap1", actionHash: "h1", applied: true, outcome: "applied" };
    return undefined;
  });
  const parent = new AbortController();
  const verifySpend = vi.fn(async () => ("verify" in opts ? (opts.verify as typeof proof | null) : proof));
  const sup = createNativeSupervisor({
    invoke, now: () => now, controlId: "ctl", signal: parent.signal, verifySpend,
    effectFor: () => ("effect" in opts ? (opts.effect ?? null) : { op: "click", x: 4, y: 5, value: "3" }),
  });
  return { sup, invoke, calls, parent, verifySpend };
}
const names = (c: Array<[string, unknown]>) => c.map(([n]) => n);

describe("native supervisor adapter (OFF, fake host)", () => {
  it("arms after the verified spend, applies once, and returns a matching receipt", async () => {
    const f = setup();
    const active = new AbortController();
    expect(await f.sup.verifyLocal(ticket(), target, active.signal)).toEqual(proof);
    const arm = f.calls.find(([n]) => n === "computer_effect_arm")?.[1] as { input: Record<string, unknown> };
    expect(arm.input).toMatchObject({ approvalId: "ap1", actionHash: "h1", controlId: "ctl", app: "com.apple.Notes", op: "click", x: 4, y: 5, value: "3", ttlMs: 30_000 });
    const receipt = await f.sup.apply(ticket(), new AbortController().signal);
    expect(receipt).toEqual({ applied: true, approvalId: "ap1", actionHash: "h1" });
    expect(names(f.calls)).toEqual(["computer_effect_arm", "computer_effect_apply"]);
    // A second apply never reaches native: the permit is spent.
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
    expect(names(f.calls).filter(n => n === "computer_effect_apply")).toHaveLength(1);
  });

  it.each([
    ["no spend proof", { verify: null }],
    ["proof for another approval", { verify: { ...proof, approvalId: "other" } }],
    ["proof for another action", { verify: { ...proof, actionHash: "other" } }],
    ["proof for another connection", { verify: { ...proof, connectionId: "other" } }],
    ["unsupported effect", { effect: null }],
    ["fractional point", { effect: { op: "click", x: 1.5, y: 2 } as NativeEffect }],
  ])("never arms native for %s", async (_name, opts) => {
    const f = setup(opts);
    expect(await f.sup.verifyLocal(ticket(), target, new AbortController().signal)).toBeNull();
    expect(names(f.calls)).not.toContain("computer_effect_arm");
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
    expect(names(f.calls)).not.toContain("computer_effect_apply");
  });

  it("refuses an expired window and a refused arm", async () => {
    const f = setup();
    expect(await f.sup.verifyLocal(ticket({ expiresAtMs: now }), target, new AbortController().signal)).toBeNull();
    f.invoke.mockRejectedValueOnce(new Error("no trusted spend verifier is installed"));
    expect(await f.sup.verifyLocal(ticket(), target, new AbortController().signal)).toBeNull();
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
  });

  it("disarms native when the turn is cancelled after arming, and never applies", async () => {
    const f = setup();
    await f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    f.parent.abort();
    expect(names(f.calls)).toContain("computer_effect_arm");
    await Promise.resolve();
    expect(names(f.calls)).toContain("computer_effect_disarm");
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
    expect(names(f.calls)).not.toContain("computer_effect_apply");
  });

  it("refuses a delivery that is already cancelled", async () => {
    const f = setup();
    await f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    const delivery = new AbortController();
    delivery.abort();
    expect((await f.sup.apply(ticket(), delivery.signal)).applied).toBe(false);
    expect(names(f.calls)).not.toContain("computer_effect_apply");
  });

  it.each([
    ["another approval", { approvalId: "x", actionHash: "h1", applied: true, outcome: "applied" }],
    ["another action", { approvalId: "ap1", actionHash: "x", applied: true, outcome: "applied" }],
    ["a failed settlement", { approvalId: "ap1", actionHash: "h1", applied: false, outcome: "failed" }],
    ["a denied settlement", { approvalId: "ap1", actionHash: "h1", applied: false, outcome: "denied" }],
    ["applied without the outcome", { approvalId: "ap1", actionHash: "h1", applied: true, outcome: "failed" }],
    ["nothing", null],
  ])("does not report applied for %s", async (_name, settle) => {
    const f = setup({ settle });
    await f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
  });

  it("a thrown native apply is not applied and is not retried", async () => {
    const f = setup();
    await f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    f.invoke.mockRejectedValueOnce(new Error("lost"));
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
    expect((await f.sup.apply(ticket(), new AbortController().signal)).applied).toBe(false);
    expect(f.invoke.mock.calls.filter(([n]) => n === "computer_effect_apply")).toHaveLength(1);
  });
});

describe("handoff awaits an asynchronous native apply", () => {
  it("reports applied only after the settlement matches", async () => {
    const f = setup();
    const h = createHandoff(() => now);
    const t = ticket();
    const status = await h.supervise("ctl", target.bundleId, 60_000, () => true, {
      ...f.sup,
      async run(turn) {
        const p = await turn.verifyLocal(t, target, new AbortController().signal);
        if (!p) throw new Error("no proof");
        const r = await turn.dispatch(t, new AbortController().signal);
        return { applied: Number(r.applied) };
      },
    });
    expect(status).toBe("applied");
    expect(names(f.calls)).toEqual(["computer_effect_arm", "computer_effect_apply"]);
  });

  it("a mismatching settlement is unconfirmed, never applied", async () => {
    const f = setup({ settle: { approvalId: "x", actionHash: "h1", applied: true, outcome: "applied" } });
    const h = createHandoff(() => now);
    const t = ticket();
    const status = await h.supervise("ctl", target.bundleId, 60_000, () => true, {
      ...f.sup,
      async run(turn) {
        await turn.verifyLocal(t, target, new AbortController().signal);
        const r = await turn.dispatch(t, new AbortController().signal);
        return { applied: Number(r.applied) };
      },
    });
    expect(status).toBe("unconfirmed");
  });
});

describe("handoff retires and holds native authority", () => {
  const drive = (f: ReturnType<typeof setup>, h: ReturnType<typeof createHandoff>, current: () => boolean, run: Parameters<typeof h.supervise>[4]["run"]) =>
    h.supervise("ctl", target.bundleId, 60_000, current, { ...f.sup, run });

  it("releases the native permit when the turn ends without an effect", async () => {
    const f = setup();
    const t = ticket();
    let live = true;
    const status = await drive(f, createHandoff(() => now), () => live, async (turn) => {
      await turn.verifyLocal(t, target, new AbortController().signal);
      live = false; // focus changed after arming
      return { applied: 0 };
    });
    expect(status).toBe("denied");
    await Promise.resolve();
    expect(names(f.calls)).toEqual(["computer_effect_arm", "computer_effect_disarm"]);
  });

  it("releases on cancel()", async () => {
    const f = setup();
    const h = createHandoff(() => now);
    const t = ticket();
    const status = await drive(f, h, () => true, async (turn) => {
      await turn.verifyLocal(t, target, new AbortController().signal);
      h.cancel();
      await new Promise(() => undefined);
      return { applied: 0 };
    });
    expect(status).toBe("denied");
    await Promise.resolve();
    expect(names(f.calls)).toContain("computer_effect_disarm");
    expect(names(f.calls)).not.toContain("computer_effect_apply");
  });

  it("keeps ownership until an in-flight native apply settles", async () => {
    const f = setup();
    let finish: (v: unknown) => void = () => undefined;
    f.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "computer_effect_apply") return new Promise((r) => { finish = r; });
      return undefined;
    });
    const h = createHandoff(() => now);
    const t = ticket();
    const first = drive(f, h, () => true, async (turn) => {
      await turn.verifyLocal(t, target, new AbortController().signal);
      void turn.dispatch(t, new AbortController().signal);
      h.cancel();
      return { applied: 0 };
    });
    expect(await first).toBe("unconfirmed");
    let ran = 0;
    await drive(f, h, () => true, async () => { ran++; return { applied: 0 }; });
    expect(ran).toBe(0);
    finish({ approvalId: "ap1", actionHash: "h1", applied: true, outcome: "applied" });
    await new Promise((r) => setTimeout(r, 0));
    await drive(f, h, () => true, async () => { ran++; return { applied: 0 }; });
    expect(ran).toBe(1);
  });

  it("does not apply a permit armed for a different approval", async () => {
    const f = setup();
    await f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    const other = { ...ticket(), approvalId: "ap2" };
    expect((await f.sup.apply(other, new AbortController().signal)).applied).toBe(false);
    expect(names(f.calls)).not.toContain("computer_effect_apply");
  });
});

describe("ttl and targeted disarm", () => {
  it.each([[now + 0.5, null], [now + 1500.7, 1500]])("expiry %s gives ttl %s", async (expires, ttl) => {
    const f = setup();
    const got = await f.sup.verifyLocal(ticket({ expiresAtMs: expires }), target, new AbortController().signal);
    expect(got === null).toBe(ttl === null);
    const arm = f.calls.find(([n]) => n === "computer_effect_arm")?.[1] as { input: { ttlMs: number } } | undefined;
    expect(arm?.input.ttlMs).toBe(ttl ?? undefined);
  });
  it("disarms only the named approval, and never after a late arm for an ended turn leaks", async () => {
    const f = setup();
    await f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    f.sup.release?.();
    await Promise.resolve();
    expect(f.calls.find(([n]) => n === "computer_effect_disarm")?.[1]).toEqual({ approvalId: "ap1", actionHash: "h1" });
  });
  it("an arm that lands after release is disarmed and refused", async () => {
    const f = setup();
    let land: () => void = () => undefined;
    f.invoke.mockImplementationOnce(async () => new Promise<void>((r) => { land = r; }));
    const pending = f.sup.verifyLocal(ticket(), target, new AbortController().signal);
    await Promise.resolve(); await Promise.resolve();
    f.sup.release?.();
    land();
    expect(await pending).toBeNull();
    await Promise.resolve();
    expect(names(f.calls)).toContain("computer_effect_disarm");
  });
});
