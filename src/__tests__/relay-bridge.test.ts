import { describe, it, expect } from "vitest";
import {
  RelayBridge,
  bridgeGovernance,
  resolveApproval,
  resolveRejection,
  type BridgeHandlers,
  type RelayTransport,
} from "../relay-bridge";
import { createMemoryGovernance } from "../governance";
import type { SessionEventInput, SessionRegistration } from "../relay-protocol";

const SECRET_KEY = "sk-ant-SUPERSECRET0123456789abcdef0123456789";

/** In-memory fake transport — captures every call, exposes `emitCmd` so a
 * test can simulate an inbound ControlCommand exactly like the real
 * fetch+SSE transport would hand a parsed payload to `onCmd`. */
function fakeTransport(sessionId = "sess_1") {
  const registerCalls: SessionRegistration[] = [];
  const postCalls: SessionEventInput[] = [];
  let onCmd: ((raw: unknown) => void) | null = null;
  let unsubscribed = false;

  const transport: RelayTransport = {
    async register(reg) {
      registerCalls.push(reg);
      return { sessionId };
    },
    async postEvent(_sessionId, ev) {
      postCalls.push(ev);
    },
    subscribeCommands(_sessionId, cb) {
      onCmd = cb;
      return () => {
        unsubscribed = true;
      };
    },
  };

  return {
    transport,
    registerCalls,
    postCalls,
    emitCmd: (raw: unknown) => onCmd?.(raw),
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

function fakeHandlers(overrides: Partial<BridgeHandlers> = {}): BridgeHandlers & {
  steered: string[];
  approved: string[];
  rejected: string[];
  killed: number;
} {
  const steered: string[] = [];
  const approved: string[] = [];
  const rejected: string[] = [];
  let killed = 0;
  return {
    steered,
    approved,
    rejected,
    get killed() {
      return killed;
    },
    onSteer: overrides.onSteer ?? ((msg) => steered.push(msg)),
    onApprove: overrides.onApprove ?? (async (id) => { approved.push(id); }),
    onReject: overrides.onReject ?? (async (id) => { rejected.push(id); }),
    onKill: overrides.onKill ?? (async () => { killed += 1; }),
  } as any;
}

describe("RelayBridge — register + subscribe", () => {
  it("start() registers with the transport and returns the minted sessionId", async () => {
    const { transport, registerCalls } = fakeTransport("sess_42");
    const bridge = new RelayBridge(transport, fakeHandlers());
    const out = await bridge.start({ surface: "desktop", label: "my session" });
    expect(out.sessionId).toBe("sess_42");
    expect(bridge.getSessionId()).toBe("sess_42");
    expect(registerCalls).toEqual([{ surface: "desktop", label: "my session" }]);
  });

  it("subscribes to commands for the minted session id", async () => {
    let subscribedFor: string | undefined;
    const transport: RelayTransport = {
      async register() {
        return { sessionId: "sess_9" };
      },
      async postEvent() {},
      subscribeCommands(sessionId, _cb) {
        subscribedFor = sessionId;
        return () => {};
      },
    };
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });
    expect(subscribedFor).toBe("sess_9");
  });

  it("stop() mirrors status:ended then unsubscribes; no-ops if never started", async () => {
    const fake = fakeTransport();
    const bridge = new RelayBridge(fake.transport, fakeHandlers());

    // never started — stop() must not throw or post anything
    await bridge.stop();
    expect(fake.postCalls).toEqual([]);

    await bridge.start({ surface: "desktop" });
    expect(fake.unsubscribed).toBe(false);
    await bridge.stop();
    expect(fake.postCalls).toEqual([{ type: "status", state: "ended" }]);
    expect(fake.unsubscribed).toBe(true);
    expect(bridge.getSessionId()).toBeNull();
  });
});

describe("RelayBridge — emit* applies client-side redaction", () => {
  it("emitAudit / emitAgentTurn / emitApprovalRequest never post a raw secret", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    await bridge.emitAudit(`granted access with ${SECRET_KEY}`);
    await bridge.emitAgentTurn(`used key ${SECRET_KEY} to fetch data`);
    await bridge.emitApprovalRequest("act_1", "command.run", `run with ${SECRET_KEY}?`);

    for (const ev of postCalls) {
      expect(JSON.stringify(ev)).not.toContain(SECRET_KEY);
    }
  });

  it("emitOutput base64-encodes AND redacts the decoded text", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    await bridge.emitOutput(`stdout: key=${SECRET_KEY}`);
    expect(postCalls).toHaveLength(1);
    const ev = postCalls[0];
    if (ev.type !== "output") throw new Error("unreachable");
    const decoded = Buffer.from(ev.textB64, "base64").toString("utf8");
    expect(decoded).not.toContain(SECRET_KEY);
    expect(decoded).toContain("«redacted»");
  });

  it("emit* no-ops before start() (no sessionId yet) — never throws", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await expect(bridge.emitAudit("too early")).resolves.toBeUndefined();
    expect(postCalls).toEqual([]);
  });

  it("a postEvent failure is swallowed — never breaks the local caller", async () => {
    const transport: RelayTransport = {
      async register() {
        return { sessionId: "sess_1" };
      },
      async postEvent() {
        throw new Error("network down");
      },
      subscribeCommands() {
        return () => {};
      },
    };
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });
    await expect(bridge.emitAudit("hello")).resolves.toBeUndefined();
  });
});

describe("RelayBridge — inbound command dispatch", () => {
  it("routes steer/approve/reject/kill to the matching handler", async () => {
    const { transport, emitCmd } = fakeTransport();
    const handlers = fakeHandlers();
    const bridge = new RelayBridge(transport, handlers);
    await bridge.start({ surface: "desktop" });

    emitCmd({ type: "steer", message: "go check the logs" });
    emitCmd({ type: "approve", actionId: "act_1" });
    emitCmd({ type: "reject", actionId: "act_2" });
    emitCmd({ type: "kill" });

    // approve/reject/kill are async — flush microtasks.
    await new Promise((r) => setTimeout(r, 0));

    expect(handlers.steered).toEqual(["go check the logs"]);
    expect(handlers.approved).toEqual(["act_1"]);
    expect(handlers.rejected).toEqual(["act_2"]);
    expect(handlers.killed).toBe(1);
  });

  it("ignores an unknown/malformed command — never throws, no handler fires", async () => {
    const { transport, emitCmd } = fakeTransport();
    const handlers = fakeHandlers();
    const bridge = new RelayBridge(transport, handlers);
    await bridge.start({ surface: "desktop" });

    expect(() => emitCmd({ type: "teleport", coords: [1, 2] })).not.toThrow();
    expect(() => emitCmd({ type: "steer" /* missing message */ })).not.toThrow();
    expect(() => emitCmd(null)).not.toThrow();
    expect(() => emitCmd("just a string")).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));

    expect(handlers.steered).toEqual([]);
    expect(handlers.approved).toEqual([]);
    expect(handlers.rejected).toEqual([]);
    expect(handlers.killed).toBe(0);
  });

  it("a handler that throws does not kill the bridge — the NEXT command still dispatches", async () => {
    const { transport, emitCmd } = fakeTransport();
    const steered: string[] = [];
    const handlers = fakeHandlers({
      onSteer: () => {
        throw new Error("boom — steer handler exploded");
      },
    });
    const bridge = new RelayBridge(transport, handlers);
    await bridge.start({ surface: "desktop" });

    expect(() => emitCmd({ type: "steer", message: "first (throws)" })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));

    // bridge is still alive — a second, unrelated command still dispatches.
    emitCmd({ type: "kill" });
    await new Promise((r) => setTimeout(r, 0));
    expect(handlers.killed).toBe(1);
    void steered;
  });

  it("an onApprove/onReject rejection is swallowed too (async handler path)", async () => {
    const { transport, emitCmd } = fakeTransport();
    const handlers = fakeHandlers({
      onApprove: async () => {
        throw new Error("governance backend unreachable");
      },
    });
    const bridge = new RelayBridge(transport, handlers);
    await bridge.start({ surface: "desktop" });

    expect(() => emitCmd({ type: "approve", actionId: "act_x" })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));

    emitCmd({ type: "kill" });
    await new Promise((r) => setTimeout(r, 0));
    expect(handlers.killed).toBe(1);
  });
});

describe("bridgeGovernance — observation decorator", () => {
  it("mirrors one host-prepared action without a second grant or raw detail payload", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers()); await bridge.start({ surface: "desktop" });
    const gov = createMemoryGovernance(); const request = vi.spyOn(gov, "request");
    const wrapped = bridgeGovernance(gov, bridge);
    const prepared = { actionId: "host-prepared", kind: "mcp.tool", decision: "require-approval" as const, reason: "native" };
    const detail = { summary: "MCP tool", argv: ["PRIVATE_ARGUMENT"], path: "PRIVATE_ENV" };
    wrapped.observePrepared!(prepared, detail); wrapped.observePrepared!(prepared, detail);
    await Promise.resolve();
    const events = postCalls.filter(event => event.type === "approval-request");
    expect(events).toHaveLength(1); expect(JSON.stringify(events)).toContain("host-prepared");
    expect(JSON.stringify(events)).not.toContain("PRIVATE_"); expect(request).not.toHaveBeenCalled();
  });

  it("mirrors a require-approval GateResult to emitApprovalRequest", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    const gov = createMemoryGovernance();
    const wrapped = bridgeGovernance(gov, bridge);

    // "command.run" is not in the auto-allow set → require-approval.
    const result = await wrapped.request("command.run", { argv: ["ls"], summary: "list files" });
    expect(result.decision).toBe("require-approval");

    const approvalEvents = postCalls.filter((e) => e.type === "approval-request");
    expect(approvalEvents).toHaveLength(1);
    const ev = approvalEvents[0];
    if (ev.type !== "approval-request") throw new Error("unreachable");
    expect(ev.actionId).toBe(result.actionId);
    expect(ev.kind).toBe("command.run");
    expect(ev.dialogText).toBe("list files");
  });

  it("does NOT emit an approval-request for an auto-allow decision", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    const gov = createMemoryGovernance();
    const wrapped = bridgeGovernance(gov, bridge);

    const result = await wrapped.request("probe.detect");
    expect(result.decision).toBe("auto-allow");
    expect(postCalls.filter((e) => e.type === "approval-request")).toEqual([]);
  });

  it("does NOT emit for a hard-deny decision either", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    const gov = createMemoryGovernance();
    const wrapped = bridgeGovernance(gov, bridge);

    const result = await wrapped.request("command.run", { argv: ["rm", "-rf", "/"] });
    expect(result.decision).toBe("deny");
    expect(postCalls.filter((e) => e.type === "approval-request")).toEqual([]);
  });

  it("mirrors settle() outcomes to emitAudit", async () => {
    const { transport, postCalls } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    const gov = createMemoryGovernance();
    const wrapped = bridgeGovernance(gov, bridge);
    await wrapped.settle("command.run", "success", { summary: "ls completed" });

    const auditEvents = postCalls.filter((e) => e.type === "audit");
    expect(auditEvents).toHaveLength(1);
    const ev = auditEvents[0];
    if (ev.type !== "audit") throw new Error("unreachable");
    expect(ev.summary).toContain("command.run");
    expect(ev.summary).toContain("success");
    expect(ev.summary).toContain("ls completed");
  });

  it("approve/reject/consume/recent/policy pass straight through to the wrapped governance", async () => {
    const { transport } = fakeTransport();
    const bridge = new RelayBridge(transport, fakeHandlers());
    await bridge.start({ surface: "desktop" });

    const gov = createMemoryGovernance();
    const wrapped = bridgeGovernance(gov, bridge);

    const req = await wrapped.request("command.run", { argv: ["ls"] });
    const { token } = await wrapped.approve(req.actionId);
    expect(token).toBeTruthy();
    const consumed = await wrapped.consume(token, "command.run", { argv: ["ls"] });
    expect(consumed).toBe(true);
    expect(wrapped.policy()).toEqual(gov.policy());
    expect((await wrapped.recent(10)).length).toBeGreaterThan(0);
  });
});

describe("resolveApproval / resolveRejection — native-dialog vs companion race", () => {
  it("first resolver wins and gets a token; the second is a safe no-op (no throw)", async () => {
    const gov = createMemoryGovernance();
    const req = await gov.request("command.run", { argv: ["ls"] });
    expect(req.decision).toBe("require-approval");

    const first = await resolveApproval(gov, req.actionId);
    expect(first.resolved).toBe(true);
    if (!first.resolved) throw new Error("unreachable");
    expect(first.token).toBeTruthy();

    // Someone else (e.g. a native dialog) already resolved it — the second
    // caller must not throw, and must honestly report it did not resolve.
    const second = await resolveApproval(gov, req.actionId);
    expect(second.resolved).toBe(false);
  });

  it("resolveApproval on an unknown actionId is a safe no-op too", async () => {
    const gov = createMemoryGovernance();
    const out = await resolveApproval(gov, "act_never_existed");
    expect(out.resolved).toBe(false);
  });

  it("resolveRejection never throws, even for an already-resolved or unknown actionId", async () => {
    const gov = createMemoryGovernance();
    const req = await gov.request("command.run", { argv: ["ls"] });
    await resolveApproval(gov, req.actionId); // resolved by "the native dialog"
    await expect(resolveRejection(gov, req.actionId)).resolves.toBeUndefined();
    await expect(resolveRejection(gov, "act_never_existed")).resolves.toBeUndefined();
  });
});

it("retires mirrored approvals and ignores late request replies on invalidation", async () => {
  const { transport, postCalls } = fakeTransport();
  const bridge = new RelayBridge(transport, fakeHandlers());
  await bridge.start({ surface: "desktop" });
  const wrapped = bridgeGovernance(createMemoryGovernance(), bridge);
  const first = await wrapped.request("command.run", {});
  const pending = wrapped.request("command.run", {});
  await wrapped.invalidate();
  const late = await pending;
  expect(wrapped.mirroredAgeMs(first.actionId)).toBeNull();
  expect(wrapped.mirroredAgeMs(late.actionId)).toBeNull();
  const fresh = await wrapped.request("command.run", {});
  expect(wrapped.mirroredAgeMs(fresh.actionId)).not.toBeNull();
  expect(postCalls.filter(e => e.type === "approval-request")).toHaveLength(2);
  await bridge.stop();
});

describe("receipts (relay commands v2, MOB-07)", () => {
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  async function live(overrides: Partial<BridgeHandlers> = {}, receipts = true) {
    const relay = fakeTransport();
    const steered: unknown[][] = [];
    const handlers: BridgeHandlers = {
      onSteer: (...args) => { steered.push(args); return "written"; }, onApprove: async () => {}, onReject: async () => {},
      onKill: async () => "signalled", currentTurnId: () => "run-1", ...overrides,
    };
    const bridge = new RelayBridge(relay.transport, handlers, { receipts });
    await bridge.start({ surface: "desktop" });
    const told = () => relay.postCalls.filter(e => e.type === "command-receipt");
    return { relay, bridge, steered, told };
  }
  const steer = { type: "steer", message: "go", commandId: "cmd_00000001" };

  it("a message is done once, however often it comes, and each time gets the same answer", async () => {
    const f = await live();
    f.relay.emitCmd({ ...steer, turnId: "run-0" });
    f.relay.emitCmd({ ...steer, turnId: "run-0" });
    await settle();
    expect(f.steered).toEqual([["go", { turnId: "run-0" }]]);
    const answer = { type: "command-receipt", commandId: "cmd_00000001", outcome: "written", turnId: "run-1" };
    expect(f.told()).toEqual([answer, answer]);
  });

  it("a Stop is never taken for the repeat of a message, and a handler that failed is answered with nothing", async () => {
    let stops = 0;
    const f = await live({ onSteer: () => { throw new Error("broken"); }, onKill: async () => { stops++; return "signalled"; } });
    f.relay.emitCmd(steer);
    f.relay.emitCmd({ type: "kill", commandId: steer.commandId });
    await settle();
    expect(stops).toBe(1);
    expect(f.told()).toEqual([expect.objectContaining({ outcome: "signalled" })]);
  });

  it("the answer of a Stop goes out before the session it ends", async () => {
    let bridge!: RelayBridge;
    const f = await live({ onKill: async () => { void bridge.stop(); return "signalled"; } });
    bridge = f.bridge;
    f.relay.emitCmd({ type: "kill", commandId: "cmd_00000002" });
    await settle();
    expect(f.relay.postCalls.map(e => e.type)).toEqual(["command-receipt", "status"]);
    expect(f.relay.unsubscribed).toBe(true);
  });

  it("the turn is told once per change, the newest last", async () => {
    const f = await live();
    for (const id of ["run-1", "run-2", null, null]) f.bridge.emitTurn(id);
    await settle();
    expect(f.relay.postCalls).toEqual([{ type: "turn", turnId: "run-1" }, { type: "turn", turnId: null }]);
  });

  it("off: ids are ignored and nothing new is posted", async () => {
    const f = await live({}, false);
    f.relay.emitCmd({ ...steer, turnId: "run-0" });
    f.relay.emitCmd(steer);
    f.bridge.emitTurn("run-1");
    await settle();
    expect(f.steered).toEqual([["go"], ["go"]]);
    expect(f.relay.postCalls).toEqual([]);
  });
});
