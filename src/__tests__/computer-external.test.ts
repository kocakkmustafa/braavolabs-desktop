import { describe, expect, it, vi } from "vitest";
import { CONTROL_STOPPED, createExternalComputerIntake, externalComputerDriver, NOTHING_SENT, type ExternalComputerDriver, type ExternalDeps, type ExternalSource } from "../computer-external";
import type { ComputerAction } from "../computer";
import { createMemoryGovernance, type ActionDetail } from "../governance";

const NOW = 1_800_000_000_000;
const base = (over: Record<string, unknown> = {}) => ({
  version: "external-computer.v1", requestId: "r1", issuedAtMs: NOW,
  source: { kind: "sdk", label: "Agent SDK" }, sessionId: "cs_1",
  app: { bundleId: "com.apple.Notes" }, action: { op: "click", x: 1, y: 2, revision: 3 }, ...over,
});

function setup(over: Partial<ExternalDeps> = {}) {
  const calls: Array<{ op: string; token: string | null }> = [];
  const sources: ExternalSource[] = [];
  const driver: ExternalComputerDriver = { dispatch: vi.fn(async (a: ComputerAction, _app, _s, token, source) => { calls.push({ op: a.op, token }); sources.push(source); return { ok: true, png: "iVBOR", width: 1, height: 1 }; }) };
  const gate = vi.fn(async (_k: string, _d: unknown) => ({ ok: true as const, token: "tok" }));
  const audit = vi.fn();
  const deps: ExternalDeps = {
    enabled: true, now: () => NOW, session: () => ({ id: "cs_1", active: true, allowApps: ["com.apple.Notes"] }),
    gate, driver, audit, hostNamesSource: () => true, ...over,
  };
  return { handle: createExternalComputerIntake(deps), calls, sources, gate, audit, driver };
}

describe("external computer intake", () => {
  it("is off unless enabled and never reaches gate or driver", async () => {
    const s = setup({ enabled: false });
    expect(await s.handle(base())).toMatchObject({ ok: false, code: "off" });
    expect(s.gate).not.toHaveBeenCalled();
    expect(s.calls).toEqual([]);
  });

  it("runs an approved click through the same gate, naming the external source", async () => {
    const s = setup();
    const out = await s.handle(base());
    expect(out).toMatchObject({ ok: true, requestId: "r1" });
    expect(s.gate).toHaveBeenCalledTimes(1);
    const [kind, detail] = s.gate.mock.calls[0] as [string, { summary: string; app: string }];
    expect(kind).toBe("computer.interact");
    expect(detail.summary).toMatch(/^\[external sdk:Agent SDK\] click at 1,2/);
    expect(s.calls).toEqual([{ op: "click", token: "tok" }]);
  });

  it("rejects unknown fields, bad shapes, oversize text and bidi labels", async () => {
    const s = setup();
    for (const bad of [
      { ...base(), extra: 1 }, base({ action: { op: "shell", cmd: "ls" } }), base({ action: { op: "type", text: "x" } }), base({ action: { op: "key", keys: "cmd+space" } }), base({ action: { op: "scroll", x: 1, y: 1, dx: 1, dy: 1 } }), base({ action: { op: "click", x: 1, y: 2 } }), base({ app: { bundleId: "com.apple.Notes", name: "Notes" } }), base({ source: { kind: "sdk", label: "a\u3164b" } }),
      ...["a".repeat(49), "a".repeat(32), "sk-agent", "a  b", " a", "a\nb", ""].map(label => base({ source: { kind: "sdk", label } })), base({ source: { kind: "pane", label: "a" } }),
      base({ source: { kind: "sdk", label: "ev\u202Eil" } }), base({ action: { op: "click", x: 1.5, y: 2 } }), null, "x",
    ]) expect(await s.handle(bad)).toMatchObject({ ok: false, code: "malformed" });
    expect(s.gate).not.toHaveBeenCalled();
  });

  it("refuses stale and replayed requests, and a refused request still burns its id", async () => {
    const s = setup();
    expect(await s.handle(base({ requestId: "old", issuedAtMs: NOW - 61_000 }))).toMatchObject({ code: "stale" });
    expect(await s.handle(base())).toMatchObject({ ok: true });
    expect(await s.handle(base())).toMatchObject({ code: "replayed" });
    const t = setup({ session: () => null });
    expect(await t.handle(base({ requestId: "b" }))).toMatchObject({ code: "no-session" });
    expect(await t.handle(base({ requestId: "b" }))).toMatchObject({ code: "replayed" });
  });

  it("needs the user's own live session, the same id and an app the user allowed", async () => {
    expect(await setup({ session: () => ({ id: "cs_1", active: false, allowApps: ["com.apple.Notes"] }) }).handle(base())).toMatchObject({ code: "no-session" });
    expect(await setup().handle(base({ sessionId: "cs_other" }))).toMatchObject({ code: "wrong-session" });
    expect(await setup().handle(base({ app: { bundleId: "com.example.Other" } }))).toMatchObject({ code: "app-not-allowed" });
  });

  it("applies the never-controllable lists even for an allowed app", async () => {
    const s = setup({ session: () => ({ id: "cs_1", active: true, allowApps: ["com.apple.Terminal", "com.apple.Notes"] }) });
    expect(await s.handle(base({ requestId: "t", app: { bundleId: "com.apple.Terminal" } }))).toMatchObject({ code: "blocked" });
    expect(s.gate).not.toHaveBeenCalled();
    expect(s.calls).toEqual([]);
  });

  it("a user reject never reaches the driver", async () => {
    const s = setup({ gate: vi.fn(async () => ({ ok: false as const, reason: "rejected" })) });
    expect(await s.handle(base())).toMatchObject({ ok: false, code: "denied", reason: "rejected" });
    expect(s.calls).toEqual([]);
  });

  it("every external screenshot asks; the approval is not kept for the next one", async () => {
    const s = setup();
    await s.handle(base({ requestId: "a", action: { op: "screenshot" } }));
    const out = await s.handle(base({ requestId: "b", action: { op: "screenshot" } }));
    expect(s.gate).toHaveBeenCalledTimes(2);
    expect(s.calls.map(c => c.token)).toEqual(["tok", "tok"]);
    expect(out).toMatchObject({ ok: true, result: { png: "iVBOR" } });
  });

  it("returns pixels only for a screenshot", async () => {
    const s = setup();
    const out = await s.handle(base());
    expect(out).toEqual({ ok: true, requestId: "r1", result: { ok: true, reaction: "not-checked" } });
  });

  it("serializes: a second request while the user decides is refused", async () => {
    let release: (v: { ok: true; token: string }) => void = () => {};
    let n = 0;
    const s = setup({ gate: vi.fn(() => (n++ === 0 ? new Promise(r => { release = r as typeof release; }) : Promise.resolve({ ok: true as const, token: "t" }))) as never });
    const first = s.handle(base());
    await Promise.resolve();
    expect(await s.handle(base({ requestId: "r2" }))).toMatchObject({ code: "busy" });
    release({ ok: true, token: "t" });
    expect(await first).toMatchObject({ ok: true });
    expect(await s.handle(base({ requestId: "r3" }))).toMatchObject({ ok: true });
  });

  it("a failed action is not reported as success", async () => {
    const driver: ExternalComputerDriver = { dispatch: vi.fn(async () => ({ ok: false, error: "frontmost app changed" })) };
    const s = setup({ driver });
    expect(await s.handle(base())).toMatchObject({ ok: false, code: "denied" });
  });

  it("a user refusal starts a cooldown", async () => {
    let t = NOW;
    const s = setup({ now: () => t, gate: vi.fn(async () => ({ ok: false as const, reason: "rejected" })) });
    expect(await s.handle(base({ requestId: "a" }))).toMatchObject({ code: "denied" });
    t += 1000;
    expect(await s.handle(base({ requestId: "b", issuedAtMs: t }))).toMatchObject({ code: "busy" });
    expect(await s.handle(base({ requestId: "o", issuedAtMs: t, source: { kind: "mcp", label: "other" } }))).toMatchObject({ code: "denied" });
    t += 10_000;
    expect(await s.handle(base({ requestId: "c", issuedAtMs: t }))).toMatchObject({ code: "denied" });
  });

  // Only the kind of the end, in words that are true for it. Who decided it is not the program's business.
  it.each<[string, string, { over?: Partial<ExternalDeps>; act?: unknown; end?: (c: AbortController) => void; ms?: number }]>([
    ["a no", "the last request was not allowed; wait", { over: { gate: vi.fn(async () => ({ ok: false as const, reason: "rejected" })) } }],
    ["a Stop", "computer control just stopped; wait", { end: c => c.abort(CONTROL_STOPPED) }],
    ["a lost connection", "the connection of the last request was closed; wait", { end: c => c.abort() }],
    ["no answer", "the last request was not answered in time; wait", { ms: 120_000 }],
    ["a key that is never sent", "the last request asked for something that is never allowed; wait", { act: { op: "key", keys: "cmd+space", revision: 3 } }],
    ["a step that was not done", "the last step was not done; wait", { act: { op: "step", runId: "r", stepId: "s" }, over: { signedStep: async () => ({ ok: false, sent: false, reason: "x" }) } }],
    ["a step nobody saw the end of", "it is not known whether the last step ran; wait", { act: { op: "step", runId: "r", stepId: "s" }, over: { signedStep: async () => ({ ok: false, sent: true, reason: "x" }) } }],
    ["a step that broke", "it is not known whether the last step ran; wait", { act: { op: "step", runId: "r", stepId: "s" }, over: { signedStep: async () => { throw new Error("x"); } } }],
    ["a lost connection while a step may have run", "it is not known whether the last step ran; wait", { act: { op: "step", runId: "r", stepId: "s" }, end: c => c.abort(),
      over: { signedStep: (_s, _w, gone) => new Promise(r => { gone.addEventListener("abort", () => r({ ok: false, sent: true, reason: "x" })); }) } }],
    ["a Stop during a step", "computer control just stopped; wait", { act: { op: "step", runId: "r", stepId: "s" }, end: c => c.abort(CONTROL_STOPPED),
      over: { signedStep: (_s, _w, gone) => new Promise(r => { gone.addEventListener("abort", () => r({ ok: false, sent: false, reason: "x" })); }) } }],
  ])("the pause after %s says what ended: %s", async (_name, reason, { over, act, end, ms }) => {
    vi.useFakeTimers();
    try {
      let t = NOW;
      const s = setup({ now: () => t, gate: vi.fn(() => new Promise<never>(() => undefined)), ...over });
      const gone = new AbortController();
      const first = s.handle(base({ requestId: "a", ...(act ? { action: act } : {}) }), gone.signal);
      await vi.advanceTimersByTimeAsync(0);
      end?.(gone);
      await vi.advanceTimersByTimeAsync(ms ?? 0);
      expect(await first).toMatchObject({ ok: false });
      t += 9_999;
      expect(await s.handle(base({ requestId: "b", issuedAtMs: t }))).toEqual({ ok: false, requestId: "b", code: "busy", reason });
    } finally { vi.useRealTimers(); }
  });

  it("future-dated ids and a flooded id set cannot replay an old request", async () => {
    const s = setup();
    expect(await s.handle(base({ requestId: "f", issuedAtMs: NOW + 6_000 }))).toMatchObject({ code: "stale" });
    expect(await s.handle(base({ requestId: "orig" }))).toMatchObject({ ok: true });
    for (let i = 0; i < 520; i++) await s.handle(base({ requestId: `junk${i}`, sessionId: "cs_x" }));
    expect(await s.handle(base({ requestId: "orig" }))).toMatchObject({ ok: false });
    expect(await s.handle(base({ requestId: "orig" }))).not.toMatchObject({ ok: true });
  });

  it("returns only screenshot pixels and sizes, never driver extras", async () => {
    const driver: ExternalComputerDriver = { dispatch: vi.fn(async () => ({ ok: true, png: "p", error: "e", scale: 2 })) };
    const s = setup({ driver });
    const out = await s.handle(base({ action: { op: "screenshot" } }));
    expect(out.ok && "result" in out && Object.keys(out.result).sort()).toEqual(["height", "ok", "png", "pointsHeight", "pointsWidth", "revision", "width"]);
  });

  it("tells the gate and the host the same source", async () => {
    const s = setup();
    await s.handle(base());
    await s.handle(base({ requestId: "r2", action: { op: "screenshot" } }));
    const source = { kind: "sdk", label: "Agent SDK" };
    expect(s.gate.mock.calls.map(c => (c[1] as ActionDetail).externalSource)).toEqual([source, source]);
    expect(s.sources).toEqual([source, source]);
  });

  it("refuses before asking when the host does not say it names the source", async () => {
    for (const hostNamesSource of [() => false, () => undefined as unknown as boolean, () => "true" as unknown as boolean]) {
      const s = setup({ hostNamesSource });
      expect(await s.handle(base())).toMatchObject({ ok: false, code: "host-unready" });
      expect(s.gate).not.toHaveBeenCalled();
      expect(s.calls).toEqual([]);
    }
  });

  it("sends the host the bound fields plus the source, and asks it to keep a screenshot", async () => {
    const invoke = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => ({ ok: true }));
    const s = setup({ driver: externalComputerDriver(invoke) });
    await s.handle(base());
    await s.handle(base({ requestId: "r2", action: { op: "screenshot" } }));
    const externalSource = { kind: "sdk", label: "Agent SDK" };
    expect(invoke.mock.calls.map(c => [c[0], c[1]?.token, c[1]?.input])).toEqual([
      ["computer_dispatch", "tok", { op: "click", app: "com.apple.Notes", sessionId: "cs_1", x: 1, y: 2, value: "3", externalSource }],
      ["computer_dispatch", "tok", { supervised: true, op: "screenshot", app: "com.apple.Notes", sessionId: "cs_1", x: undefined, y: undefined, value: undefined, externalSource }],
    ]);
  });

  it("never dispatches without a token", async () => {
    const s = setup({ gate: vi.fn(async () => ({ ok: true as const, token: "" })) });
    expect(await s.handle(base())).toMatchObject({ ok: false, code: "denied" });
    expect(s.calls).toEqual([]);
  });

  it("an action approved in time reports its own result, also when it ends after the timeout", async () => {
    vi.useFakeTimers();
    try {
      let approve: (v: { ok: true; token: string }) => void = () => {};
      let finish: (v: { ok: true }) => void = () => {};
      const dispatch = vi.fn(() => new Promise<{ ok: true }>(r => { finish = r; }));
      const s = setup({ driver: { dispatch }, gate: vi.fn(() => new Promise(r => { approve = r as typeof approve; })) as never });
      const settled = vi.fn();
      const out = s.handle(base()).then(r => { settled(); return r; });
      await vi.advanceTimersByTimeAsync(119_500);
      approve({ ok: true, token: "tok" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
      expect(await s.handle(base({ requestId: "r2" }))).toMatchObject({ code: "busy" });
      finish({ ok: true });
      expect(await out).toMatchObject({ ok: true });
    } finally { vi.useRealTimers(); }
  });

  it("audit lines name the source and the action, and nothing the request typed or saw", async () => {
    const s = setup();
    await s.handle(base({ action: { op: "screenshot" } }));
    await s.handle(base({ requestId: "r3" }));
    await s.handle(base({ requestId: "r2", sessionId: "cs_other" }));
    expect(s.audit.mock.calls).toEqual([
      ["external computer request ran: screenshot in com.apple.Notes (sdk:Agent SDK)"],
      ["external computer request sent: click in com.apple.Notes (sdk:Agent SDK)"],
      ["external computer request refused: wrong-session (sdk:Agent SDK)"],
    ]);
  });

  it("an approval that arrives after the timeout does nothing", async () => {
    vi.useFakeTimers();
    try {
      let approve: (v: { ok: true; token: string }) => void = () => {};
      const s = setup({ gate: vi.fn(() => new Promise(r => { approve = r as typeof approve; })) as never });
      const out = s.handle(base());
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await out).toMatchObject({ ok: false, reason: "timed out waiting for the user" });
      approve({ ok: true, token: "late" });
      await vi.advanceTimersByTimeAsync(0);
      expect(s.calls).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("an approval for an external request is not spendable as a pane action or by another source", async () => {
    const gov = createMemoryGovernance();
    const pane: ActionDetail = { app: "com.apple.Notes", selector: "cs_1" };
    const external: ActionDetail = { ...pane, externalSource: { kind: "sdk", label: "Agent SDK" } };
    const mint = async (d: ActionDetail) => (await gov.approve((await gov.request("computer.read", d)).actionId)).token;
    expect(await gov.consume(await mint(external), "computer.read", pane)).toBe(false);
    expect(await gov.consume(await mint(pane), "computer.read", external)).toBe(false);
    expect(await gov.consume(await mint(external), "computer.read", { ...external, externalSource: { kind: "mcp", label: "Agent SDK" } })).toBe(false);
    expect(await gov.consume(await mint(external), "computer.read", external)).toBe(true);
    const key: ActionDetail = { ...external, interactKind: "key", value: "enter", revision: "7" };
    const pressed = (await gov.approve((await gov.request("computer.interact", key)).actionId)).token;
    expect(await gov.consume(pressed, "computer.interact", { ...key, revision: "8" })).toBe(false);
  });

  it("with real governance the token is bound to the exact action and spends once", async () => {
    const gov = createMemoryGovernance();
    let seen: { kind: string; detail: Record<string, unknown>; token: string } | undefined;
    const gate = async (kind: string, detail: ActionDetail) => {
      const r = await gov.request(kind as never, detail);
      const { token } = await gov.approve(r.actionId);
      seen = { kind, detail: detail as Record<string, unknown>, token };
      return { ok: true as const, token };
    };
    const s = setup({ gate });
    await s.handle(base());
    expect(seen).toMatchObject({ kind: "computer.interact", detail: { app: "com.apple.Notes", x: 1, y: 2, value: "3", interactKind: "click" } });
    const other = { ...seen!.detail, x: 99 };
    expect(await gov.consume(seen!.token, seen!.kind as never, other as never)).toBe(false);
    await s.handle(base({ requestId: "r2" }));
    expect(await gov.consume(seen!.token, seen!.kind as never, seen!.detail as never)).toBe(true);
    expect(await gov.consume(seen!.token, seen!.kind as never, seen!.detail as never)).toBe(false);
  });

  it("types only what the dialog can show whole: one line, single spaces, nothing invisible", async () => {
    const s = setup();
    let n = 0;
    const type = (text: string) => s.handle(base({ requestId: `t${n++}`, action: { op: "type", text, revision: 3 } }));
    for (const bad of ["", " a", "a ", "a  b", "a\nb", "a\tb", "a\u00a0b", "a\u200bb", "a\u202eb", "a\ufe0fb", "a\u17b4b", "a\u2800b", "a\u2028b", "a\u0000b", "x".repeat(3_001)]) {
      expect(await type(bad)).toMatchObject({ code: "malformed" });
    }
    expect(s.gate).not.toHaveBeenCalled();
    for (const good of ["Milk and eggs", "\u0130stanbul'da \u00e7ay", "\u4f60\u597d", "x".repeat(3_000)]) expect(await type(good)).toMatchObject({ ok: true });
  });

  it("every input needs the number of a picture, and the gate binds it", async () => {
    const s = setup();
    const ops = [{ op: "double_click", x: 1, y: 2 }, { op: "right_click", x: 1, y: 2 }, { op: "type", text: "a" }, { op: "key", keys: "enter" }, { op: "scroll", x: 1, y: 2, dx: 0, dy: 5 }];
    for (const [i, action] of ops.entries()) {
      expect(await s.handle(base({ requestId: `a${i}`, action }))).toMatchObject({ code: "malformed" });
      expect(await s.handle(base({ requestId: `z${i}`, action: { ...action, revision: 0 } }))).toMatchObject({ code: "malformed" });
      expect(await s.handle(base({ requestId: `b${i}`, action: { ...action, revision: 9 } }))).toMatchObject({ ok: true });
    }
    expect(s.gate.mock.calls.map(c => (c[1] as ActionDetail).revision)).toEqual(ops.map(() => "9"));
  });

  it("a launcher key is blocked without a question", async () => {
    const s = setup();
    expect(await s.handle(base({ action: { op: "key", keys: "cmd+space", revision: 3 } }))).toMatchObject({ code: "blocked" });
    expect(s.gate).not.toHaveBeenCalled();
  });

  it("tells a program its session without asking anybody, and only while it is live", async () => {
    const ask = { version: "external-computer.v1", requestId: "q", issuedAtMs: NOW, source: { kind: "mcp", label: "x" }, action: { op: "session" } };
    const s = setup();
    expect(await s.handle(ask)).toEqual({ ok: true, requestId: "q", session: { id: "cs_1", apps: ["com.apple.Notes"] } });
    expect(await s.handle(ask)).toMatchObject({ code: "replayed" });
    expect(s.gate).not.toHaveBeenCalled();
    expect(await setup({ session: () => null }).handle(ask)).toMatchObject({ code: "no-session" });
    expect(await s.handle({ ...ask, requestId: "q2", sessionId: "cs_1" })).toMatchObject({ code: "malformed" });
  });

  it("says when an input may have happened, and only the host's own word says it did not", async () => {
    const fail = (message: string) => ({ driver: { dispatch: vi.fn(async () => { throw new Error(message); }) } });
    expect(await setup(fail(`${NOTHING_SENT}take a new screenshot`)).handle(base())).toMatchObject({ code: "denied", reason: "take a new screenshot" });
    expect(await setup(fail("the connection broke")).handle(base())).toMatchObject({ code: "unconfirmed" });
    expect(await setup(fail("the connection broke")).handle(base({ action: { op: "screenshot" } }))).toMatchObject({ code: "denied" });
  });

  describe("a step the phone approves", () => {
    const step = base({ action: { op: "step", runId: "run1", stepId: "s1" } });
    it("is off without the signed path and never falls back to the local question", async () => {
      const s = setup();
      expect(await s.handle(step)).toMatchObject({ code: "off" });
      expect(s.gate).not.toHaveBeenCalled();
      expect(s.calls).toEqual([]);
    });
    it("names the step, the app and the source, and is not asked for here", async () => {
      const signedStep = vi.fn(async () => ({ ok: true as const }));
      const s = setup({ signedStep });
      expect(await s.handle(step)).toEqual({ ok: true, requestId: "r1", result: { ok: true, reaction: "not-checked" } });
      expect(signedStep).toHaveBeenCalledWith({ runId: "run1", stepId: "s1", app: "com.apple.Notes" }, { kind: "sdk", label: "Agent SDK" }, expect.any(AbortSignal));
      expect(s.gate).not.toHaveBeenCalled();
    });
    it("reports not done, not known and a fault as what they are, waits 10 seconds after each, and frees the next request", async () => {
      const out = vi.fn<NonNullable<ExternalDeps["signedStep"]>>()
        .mockResolvedValueOnce({ ok: false, sent: false, reason: "not offered" })
        .mockResolvedValueOnce({ ok: false, sent: true, reason: "no answer" })
        .mockRejectedValueOnce(new Error("x"));
      let t = NOW;
      const s = setup({ signedStep: out, now: () => t });
      const ends = [{ code: "denied", reason: "not offered" }, { code: "unconfirmed" }, { code: "unconfirmed" }];
      for (const [n, end] of ends.entries()) {
        expect(await s.handle({ ...step, requestId: `r${n}`, issuedAtMs: t })).toMatchObject(end);
        t += 9_999;
        expect(await s.handle({ ...step, requestId: `early${n}`, issuedAtMs: t })).toMatchObject({ code: "busy" });
        expect(out).toHaveBeenCalledTimes(n + 1);
        t += 1;
      }
      expect(await s.handle(base({ requestId: "r4", issuedAtMs: t }))).toMatchObject({ ok: true });
    });
  });
});
