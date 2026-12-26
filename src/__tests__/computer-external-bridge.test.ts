import { describe, expect, it, vi } from "vitest";
import { createExternalBridge, GONE_EVENT, REQUEST_EVENT } from "../computer-external-bridge";
import { externalComputerDriver, type ExternalDeps } from "../computer-external";
import type { ActionDetail } from "../governance";
import path from "./fixtures/external-computer.v1.json";

const CALL = "a".repeat(32);
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function setup(over: Partial<ExternalDeps> = {}, host: { listenFails?: boolean; result?: unknown; opening?: Promise<void> } = {}) {
  const on = new Map<string, (e: { payload: unknown }) => void>();
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    calls.push([cmd, args]);
    if (cmd === "computer_external_listen" && args?.on) await host.opening;
    if (cmd === "computer_external_listen" && host.listenFails && args?.on) throw new Error("no socket");
    return cmd === "computer_dispatch" ? host.result ?? { ok: true } : undefined;
  });
  const listen = vi.fn(async (event: string, act: (e: { payload: unknown }) => void) => { on.set(event, act); return () => { on.delete(event); }; });
  const gate = vi.fn(async (_kind: string, _detail: ActionDetail) => ({ ok: true as const, token: "tok" }));
  const state = vi.fn();
  const fresh = vi.fn(async (): Promise<unknown> => undefined);
  const after = vi.fn();
  const bridge = createExternalBridge({
    invoke, listen, fresh, state, after,
    intake: {
      now: () => path.nowMs, session: () => ({ id: path.controlId, active: true, allowApps: [path.app] }),
      gate, driver: externalComputerDriver(invoke), hostNamesSource: () => true, audit: () => undefined, ...over,
    },
  });
  const send = (request: unknown, callId = CALL) => on.get(REQUEST_EVENT)?.({ payload: { callId, request } });
  const replies = () => calls.filter(c => c[0] === "computer_external_reply").map(c => c[1]);
  return { bridge, on, calls, gate, state, fresh, after, send, replies };
}
/** What native hands over after it knew the key. */
const request = (action: { op: string }, requestId = "r1") => ({
  version: "external-computer.v1", requestId, issuedAtMs: path.nowMs, source: path.source, action,
  ...(action.op === "session" ? {} : { sessionId: path.controlId, app: { bundleId: path.app } }),
});
const held = () => {
  let allow: (v: { ok: true; token: string }) => void = () => undefined;
  return { gate: () => new Promise<{ ok: true; token: string }>(r => { allow = r; }), allow: () => allow({ ok: true, token: "late" }) };
};

describe("programs outside the app", () => {
  it("nothing listens until the session is live, and nothing after it", async () => {
    const s = setup();
    expect(s.calls).toEqual([]);
    await s.bridge.update(true);
    expect(s.calls).toEqual([["computer_external_listen", { on: true }]]);
    expect(s.state.mock.calls).toEqual([["open"]]);
    await s.bridge.update(true);
    await s.bridge.update(false);
    expect(s.calls.slice(1)).toEqual([["computer_external_listen", { on: false }]]);
    expect(s.on.size).toBe(0);
  });

  it("a session that stops while the listener is opened leaves nothing open", async () => {
    let opened = () => undefined as void;
    const s = setup({}, { opening: new Promise<void>(r => { opened = r; }) });
    void s.bridge.update(true);
    await flush();
    expect(s.calls).toEqual([["computer_external_listen", { on: true }]]);
    const closing = s.bridge.update(false);
    opened();
    await closing;
    expect(s.calls.at(-1)).toEqual(["computer_external_listen", { on: false }]);
    expect(s.on.size).toBe(0);
  });

  it("says when this Mac cannot serve programs, and tries again with the next session", async () => {
    const s = setup({}, { listenFails: true });
    await s.bridge.update(true);
    expect(s.state).toHaveBeenLastCalledWith("failed");
    expect(s.on.size).toBe(0);
    await s.bridge.update(false);
    await s.bridge.update(true);
    expect(s.calls.filter(c => c[1]?.on === true)).toHaveLength(2);
  });

  // The other half is in the Rust tests of computer_external.rs, with the same file.
  for (const c of path.cases) {
    it(`whole path, page half: ${c.name}`, async () => {
      const s = setup({}, { result: c.result });
      await s.bridge.update(true);
      s.send(request(c.action));
      await flush();
      expect(s.gate.mock.calls).toEqual(c.kind ? [[c.kind, c.detail, expect.any(AbortSignal)]] : []);
      const sent = s.calls.filter(x => x[0] === "computer_dispatch").map(x => x[1]);
      expect(sent).toEqual(c.input ? [{ token: "tok", input: c.input, ts: expect.any(Number) }] : []);
      expect(s.replies()).toEqual([{ callId: CALL, outcome: { requestId: "r1", ...c.answer } }]);
    });
  }

  it("when the program hangs up, the question goes away and an approval that comes later does nothing", async () => {
    const h = held();
    const gate = vi.fn<ExternalDeps["gate"]>(h.gate);
    const s = setup({ gate });
    await s.bridge.update(true);
    s.send(request({ op: "screenshot" }));
    await flush();
    expect(gate.mock.calls[0]?.[2]?.aborted).toBe(false);
    s.on.get(GONE_EVENT)?.({ payload: { callId: CALL } });
    expect(gate.mock.calls[0]?.[2]?.aborted).toBe(true);
    h.allow();
    await flush();
    expect(s.calls.some(c => c[0] === "computer_dispatch")).toBe(false);
    expect(s.replies()[0]?.outcome).toMatchObject({ ok: false, code: "denied", reason: "the program is gone" });
  });

  it("the same when the session stops while the user decides", async () => {
    const h = held();
    const s = setup({ gate: h.gate });
    await s.bridge.update(true);
    s.send(request({ op: "screenshot" }));
    await flush();
    await s.bridge.update(false);
    h.allow();
    await flush();
    expect(s.calls.some(c => c[0] === "computer_dispatch")).toBe(false);
    expect(s.replies()[0]?.outcome).toMatchObject({ ok: false, code: "denied", reason: "computer control was stopped" });
  });

  it("reads the session again before it answers, and ignores what is no request", async () => {
    const s = setup();
    await s.bridge.update(true);
    for (const bad of [null, {}, { callId: "x", request: {} }]) s.on.get(REQUEST_EVENT)?.({ payload: bad });
    await flush();
    expect(s.replies()).toEqual([]);
    s.fresh.mockRejectedValueOnce(new Error("busy"));
    s.send(request({ op: "screenshot" }));
    await flush();
    expect(s.fresh).toHaveBeenCalledTimes(1);
    expect(s.after).toHaveBeenCalledTimes(1);
    expect(s.replies()[0]?.outcome).toMatchObject({ ok: true });
  });

  it("asking which session is live leaves the pane alone while it knows one", async () => {
    let known = true;
    const s = setup({ session: () => (known ? { id: path.controlId, active: true, allowApps: [path.app] } : null) });
    await s.bridge.update(true);
    s.send(request({ op: "session" }));
    await flush();
    expect(s.replies()[0]?.outcome).toMatchObject({ ok: true });
    expect(s.fresh).not.toHaveBeenCalled();
    known = false;
    s.send(request({ op: "session" }, "r2"), "b".repeat(32));
    await flush();
    expect(s.fresh).toHaveBeenCalledTimes(1);
    expect(s.after).not.toHaveBeenCalled();
  });
});
