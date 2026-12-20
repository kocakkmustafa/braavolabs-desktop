import { describe, expect, it, vi } from "vitest";
import { createExternalComputerIntake, type ExternalDeps } from "../computer-external";
import type { ComputerAction, ComputerDriver } from "../computer";
import { createMemoryGovernance } from "../governance";

const NOW = 1_800_000_000_000;
const base = (over: Record<string, unknown> = {}) => ({
  version: "external-computer.v1", requestId: "r1", issuedAtMs: NOW,
  source: { kind: "sdk", label: "Agent SDK" }, sessionId: "cs_1",
  app: { bundleId: "com.apple.Notes", name: "Notes" }, action: { op: "click", x: 1, y: 2 }, ...over,
});

function setup(over: Partial<ExternalDeps> = {}) {
  const calls: Array<{ op: string; token: string | null }> = [];
  const driver: ComputerDriver = { dispatch: vi.fn(async (a: ComputerAction, _app, _s, token) => { calls.push({ op: a.op, token }); return { ok: true, png: "iVBOR", width: 1, height: 1 }; }) };
  const gate = vi.fn(async (_k: string, _d: unknown) => ({ ok: true as const, token: "tok" }));
  const audit = vi.fn();
  const deps: ExternalDeps = {
    enabled: true, now: () => NOW, session: () => ({ id: "cs_1", active: true, allowApps: ["com.apple.Notes"] }),
    gate, driver, audit, ...over,
  };
  return { handle: createExternalComputerIntake(deps), calls, gate, audit, driver };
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
      { ...base(), extra: 1 }, base({ action: { op: "shell", cmd: "ls" } }), base({ action: { op: "type", text: "x".repeat(501) } }),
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
    expect(await s.handle(base({ requestId: "k", action: { op: "key", keys: "Cmd+Space" } }))).toMatchObject({ code: "blocked" });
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
    expect(out.ok && out.result.png).toBeUndefined();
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

  it("audit lines never carry typed text or key values", async () => {
    const s = setup();
    await s.handle(base({ requestId: "ty", action: { op: "type", text: "hunter2-secret" } }));
    await s.handle(base({ requestId: "ke", action: { op: "key", keys: "cmd+s" } }));
    expect(JSON.stringify(s.audit.mock.calls)).not.toMatch(/hunter2|cmd\+s/);
  });

  it("with real governance the approval is bound to the exact action", async () => {
    const gov = createMemoryGovernance();
    const spent: boolean[] = [];
    const gate = async (kind: string, detail: never) => {
      const r = await gov.request(kind as never, detail);
      const { token } = await gov.approve(r.actionId);
      spent.push(await gov.consume(token, kind as never, { ...(detail as object), x: 99 } as never));
      return { ok: true as const, token };
    };
    const s = setup({ gate });
    await s.handle(base());
    expect(spent).toEqual([false]);
  });
});
