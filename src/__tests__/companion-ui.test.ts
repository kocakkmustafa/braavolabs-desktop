import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { captureSession, invalidateSession, isCurrentSession } from "../client";
import type { Config } from "../config";

// Execute the actual settings handlers; transport/native effects are synthetic.
const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const workspace = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "mountWorkspace")!;
function local(name: string) {
  let found: string | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText(source) === name)) found = node.getText(source);
    ts.forEachChild(node, visit);
  };
  visit(workspace); if (!found) throw Error(`Missing actual companion closure ${name}`); return found;
}
const compiled = ts.transpileModule(`let workspaceDisposed=false,activeRelayStopper=null;\n${["compBridge", "startingCompanion", "compMirror", "companionEnv", "baseGov", "syncComp", "stopActivity", "stopCompanion", "startCompanion"].map(local).join("\n")}\n({start:startCompanion,stop:stopCompanion,dispose:()=>{workspaceDisposed=true;return stopCompanion()},bridge:()=>compBridge,stopper:()=>activeRelayStopper});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function delayed<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function fixture() {
  const cfg: Config = { apiUrl: "https://synthetic.invalid/api/v1", token: "A-token" };
  const baseGov = { synthetic: "base" }, decorated = { synthetic: "decorated", mirroredAgeMs: vi.fn((_id: string) => 5 as number | null), forgetMirrored: vi.fn(), claimApproval: vi.fn((_id: string) => true), releaseApproval: vi.fn() };
  const deps = { gov: baseGov };
  const toggle = { disabled: false, classList: { toggle: vi.fn() } }, status = { textContent: "off" };
  const bridges: { options: { onContinuityGap(): void }; handlers: any; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; emitAudit: ReturnType<typeof vi.fn> }[] = [];
  const register = vi.fn(async () => ({ sessionId: "synthetic-session" }));
  const companionApprove = vi.fn(async (_env: any, _id: string) => "approved"), companionReject = vi.fn(async (_env: any, _id: string) => "rejected");
  const openApprovals = new Map(), killEverything = vi.fn(async () => ({ computer: "inactive", browser: "inactive" })), run = vi.fn(), record = vi.fn();
  class Bridge {
    handlers: any; start = register; stop = vi.fn(async () => {}); emitAudit = vi.fn(async () => {});
    constructor(_transport: unknown, handlers: any, readonly options: { onContinuityGap(): void }) { this.handlers = handlers; bridges.push(this); }
  }
  // The vm sandbox object: its properties are the script's globals, so a test can flip `stopsRunning` while a handler is live.
  const sandbox: Record<string, unknown> = { activityEnabled: false, pairing: undefined, sealedCompanion: undefined, cfg, deps, captureSession, isCurrentSession, compToggle: toggle, compStatus: status,
    t: (key: string) => key, createRelayTransport: vi.fn(), RelayBridge: Bridge, bridgeGovernance: () => decorated,
    activeSession: null, dispatching: false, mode: "compare", nextDispatchRemote: false, ta: { value: "" }, stopsRunning: 0,
    record, run, companionApprove, companionReject, openApprovals, killEverything,
  };
  const ui = runInNewContext(compiled, sandbox) as { start(): Promise<void>; stop(): Promise<void>; dispose(): Promise<void>; bridge(): unknown; stopper(): unknown };
  return { ...ui, sandbox, cfg, deps, baseGov, decorated, toggle, status, bridges, register, companionApprove, companionReject, openApprovals, killEverything, run, record };
}

describe("actual companion startup, stop and error feedback", () => {
  it("installs the bridge once and removes it immediately when stopped", async () => {
    const f = fixture(); await f.start(); expect(f.bridge()).toBe(f.bridges[0]); expect(f.deps.gov).toBe(f.decorated);
    expect(f.status.textContent).toBe("settings.companionOn"); expect(f.toggle.disabled).toBe(false);
    const end = delayed<void>(); f.bridges[0].stop.mockImplementation(() => end.promise);
    const stopping = f.stop(); expect(f.bridge()).toBeNull(); expect(f.stopper()).toBeNull(); expect(f.deps.gov).toBe(f.baseGov);
    end.resolve(); await stopping;
  });
  it("keeps a startup failure visible after cleanup and allows retry", async () => {
    const f = fixture(); f.register.mockRejectedValueOnce(new Error("RAW_PRIVATE_DETAIL"));
    await f.start(); expect(f.status.textContent).toBe("settings.companionErr"); expect(f.toggle.disabled).toBe(false);
    expect(f.bridge()).toBeNull(); expect(f.stopper()).toBeNull(); expect(f.deps.gov).toBe(f.baseGov);
    await f.start(); expect(f.status.textContent).toBe("settings.companionOn");
  });
  it("ignores duplicate starts while registration is pending", async () => {
    const f = fixture(), registration = delayed<{ sessionId: string }>(); f.register.mockImplementation(() => registration.promise);
    const pending = f.start(); await f.start(); expect(f.register).toHaveBeenCalledOnce();
    registration.resolve({ sessionId: "synthetic-session" }); await pending;
  });
  it.each(["dispose", "logout", "replacement", "api", "stop"])("does not restore a delayed startup or dispatch old commands after %s", async boundary => {
    const f = fixture(), registration = delayed<{ sessionId: string }>(); f.register.mockImplementation(() => registration.promise);
    const pending = f.start();
    if (boundary === "dispose") await f.dispose();
    if (boundary === "stop") await f.stop();
    if (boundary === "logout") { invalidateSession(f.cfg); f.cfg.token = undefined; }
    if (boundary === "replacement") f.cfg.token = "B-token";
    if (boundary === "api") f.cfg.apiUrl = "https://other.invalid/api/v1";
    registration.resolve({ sessionId: "old-session" }); await pending;
    const handlers = f.bridges[0].handlers;
    handlers.onSteer("old prompt"); await handlers.onApprove("old action"); await handlers.onReject("old action"); await handlers.onKill();
    expect(f.bridge()).toBeNull(); expect(f.stopper()).toBeNull(); expect(f.deps.gov).toBe(f.baseGov);
    expect(f.bridges[0].stop).toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled(); expect(f.record).not.toHaveBeenCalled();
    expect(f.companionApprove).not.toHaveBeenCalled(); expect(f.companionReject).not.toHaveBeenCalled(); expect(f.killEverything).not.toHaveBeenCalled();
  });
  it("does not let an old registration replace a newer pending start", async () => {
    const f = fixture(), first = delayed<{ sessionId: string }>(), second = delayed<{ sessionId: string }>();
    f.register.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const old = f.start(); await f.stop(); const current = f.start();
    first.resolve({ sessionId: "old" }); await old; expect(f.toggle.disabled).toBe(true); expect(f.bridge()).toBeNull(); expect(f.stopper()).not.toBeNull();
    second.resolve({ sessionId: "new" }); await current; expect(f.bridge()).toBe(f.bridges[1]); expect(f.toggle.disabled).toBe(false);
  });
  it("negative (BRA-231 PR-3 review Ş1): while Stop is in progress the phone's prompt and approval are refused with a visible line; after it, a prompt is accepted again", async () => {
    const f = fixture(); await f.start();
    const handlers = f.bridges[0].handlers, audit = f.bridges[0].emitAudit;
    f.sandbox.stopsRunning = 1;
    handlers.onSteer("do the thing"); await handlers.onApprove("act_9");
    expect(f.run).not.toHaveBeenCalled(); expect(f.companionApprove).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith("steer: refused — Stop is in progress on this computer");
    expect(audit).toHaveBeenCalledWith("approve: refused — Stop is in progress on this computer");
    f.sandbox.stopsRunning = 0;
    handlers.onSteer("later prompt"); expect(f.run).toHaveBeenCalledTimes(1);
  });
  it("hands a live companion approve/reject to the bound decision helpers with an env limited to THIS bridge's mirrored requests", async () => {
    const f = fixture(); await f.start();
    const handlers = f.bridges[0].handlers;
    await handlers.onApprove("act_1"); await handlers.onReject("act_2");
    const [approveEnv, approveId] = f.companionApprove.mock.calls[0]; const [rejectEnv, rejectId] = f.companionReject.mock.calls[0];
    expect([approveId, rejectId]).toEqual(["act_1", "act_2"]);
    expect(approveEnv.gov).toBe(f.decorated); expect(approveEnv.open).toBe(f.openApprovals);
    expect(approveEnv.ageMs("act_1")).toBe(5); approveEnv.forget("act_1"); expect(f.decorated.forgetMirrored).toHaveBeenCalledWith("act_1");
    approveEnv.audit("hello phone"); expect(f.bridges[0].emitAudit).toHaveBeenCalledWith("hello phone");
    expect(approveEnv.t("companion.waitingHere")).toBe("companion.waitingHere");
    expect(rejectEnv.ageMs("act_2")).toBe(5);
    // one approve at a time per request, and the env knows whether this bridge is still the live companion
    expect(approveEnv.claim("act_1")).toBe(true); approveEnv.release("act_1");
    expect(f.decorated.claimApproval).toHaveBeenCalledWith("act_1"); expect(f.decorated.releaseApproval).toHaveBeenCalledWith("act_1");
    expect(approveEnv.owns()).toBe(true);
    await f.stop();
    expect(approveEnv.owns()).toBe(false); // switched off while a native confirm was open (Codex P2 ui.ts:1412)
    expect(approveEnv.claim("act_1")).toBe(false); // and nothing can be claimed any more
  });
  it("after the companion stops, no request is answerable from it any more (the mirror is dropped)", async () => {
    const f = fixture(); await f.start();
    const handlers = f.bridges[0].handlers;
    await f.stop();
    await handlers.onApprove("act_1");
    expect(f.companionApprove).not.toHaveBeenCalled(); // the stale bridge no longer owns anything
  });
});

it("a retired Stop callback cannot disconnect a new companion in the same workspace", async () => {
  const f = fixture();
  await f.start();
  const old = f.stopper() as () => Promise<void>;
  await f.stop();
  await f.start();
  await old();
  expect(f.bridge()).toBe(f.bridges[1]);
  expect(f.bridges[1].stop).not.toHaveBeenCalled();
});

it("routes a current phone Stop once to workspace governance and ignores it after logout", async () => {
  const f = fixture();
  await f.start();
  const { onKill } = f.bridges[0].handlers;
  await onKill();
  expect(f.killEverything).toHaveBeenCalledExactlyOnceWith(f.decorated);
  invalidateSession(f.cfg);
  await onKill();
  expect(f.killEverything).toHaveBeenCalledOnce();
});

it("keeps a continuity warning during registration but ignores retired bridges", async () => {
  const f = fixture();
  const pending = f.start();
  f.bridges[0].options.onContinuityGap();
  await pending;
  expect(f.status.textContent).toBe("settings.companionGap");
  await f.stop();
  await f.start();
  f.bridges[0].options.onContinuityGap();
  expect(f.status.textContent).toBe("settings.companionOn");
  f.bridges[1].options.onContinuityGap();
  expect(f.status.textContent).toBe("settings.companionGap");
});
