import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSession, invalidateSession, isCurrentSession } from "../client";
import type { Config } from "../config";
import { NOT_CONNECTED } from "../enroll-code";
import { LOCALES, makeT } from "../i18n";
import { mountSealedRelay } from "../relay-sealed-desktop";
import { sealedTexts } from "../relay-sealed-texts";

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
const compiled = ts.transpileModule(`let workspaceDisposed=false,activeRelayStopper=null;\n${["compBridge", "startingCompanion", "compMirror", "compTurn", "setCompTurn", "companionEnv", "baseGov", "syncComp", "stopActivity", "stopCompanion", "startCompanion"].map(local).join("\n")}\n({start:startCompanion,stop:stopCompanion,dispose:()=>{workspaceDisposed=true;return stopCompanion()},bridge:()=>compBridge,stopper:()=>activeRelayStopper,turn:setCompTurn});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function delayed<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function fixture(relayReceipts = false) {
  const cfg: Config = { apiUrl: "https://synthetic.invalid/api/v1", token: "A-token" };
  const baseGov = { synthetic: "base" }, decorated = { synthetic: "decorated", mirroredAgeMs: vi.fn((_id: string) => 5 as number | null), forgetMirrored: vi.fn(), claimApproval: vi.fn((_id: string) => true), releaseApproval: vi.fn() };
  const deps = { gov: baseGov };
  const toggle = { disabled: false, classList: { toggle: vi.fn() } }, status = { textContent: "off" };
  const bridges: { options: { onContinuityGap(): void; onRegistered?(): void; receipts?: boolean }; handlers: any; emitTurn: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; emitAudit: ReturnType<typeof vi.fn> }[] = [];
  const register = vi.fn(async () => ({ sessionId: "synthetic-session" }));
  const companionApprove = vi.fn(async (_env: any, _id: string) => "approved"), companionReject = vi.fn(async (_env: any, _id: string) => "rejected");
  const openApprovals = new Map(), killEverything = vi.fn(async (..._args: unknown[]) => ({ computer: "inactive", browser: "inactive" })), run = vi.fn(), record = vi.fn();
  class Bridge {
    handlers: any; start = register; stop = vi.fn(async () => {}); emitAudit = vi.fn(async () => {}); emitTurn = vi.fn();
    constructor(_transport: unknown, handlers: any, readonly options: { onContinuityGap(): void }) { this.handlers = handlers; bridges.push(this); }
  }
  // The vm sandbox object: its properties are the script's globals, so a test can flip `stopsRunning` while a handler is live.
  const sandbox: Record<string, unknown> = { relayReceipts, activityEnabled: false, pairing: undefined, sealedCompanion: undefined, cfg, deps, captureSession, isCurrentSession, compToggle: toggle, compStatus: status,
    t: (key: string) => key, createRelayTransport: vi.fn(), RelayBridge: Bridge, bridgeGovernance: () => decorated,
    activeSession: null, dispatching: false, mode: "compare", nextDispatchRemote: false, ta: { value: "" }, stopsRunning: 0, stopEpoch: 0,
    record, run, companionApprove, companionReject, openApprovals, killEverything,
  };
  const ui = runInNewContext(compiled, sandbox) as { start(): Promise<void>; stop(): Promise<void>; dispose(): Promise<void>; bridge(): unknown; stopper(): unknown; turn(id: string | null): void };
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

describe("receipts for the phone (VITE_BRAAVO_RELAY_RECEIPTS)", () => {
  async function live(on = true) {
    const f = fixture(on);
    await f.start();
    const [bridge] = f.bridges;
    // run() marks the turn before its first await.
    f.run.mockImplementation(() => { f.sandbox.dispatching = true; f.turn("run-1"); });
    return { ...f, bridge, handlers: bridge.handlers, field: f.sandbox.ta as { value: string } };
  }

  it("says what became of a message: taken, busy, for a turn that is over, or while Stop is at work", async () => {
    const f = await live();
    expect(f.bridge.options.receipts).toBe(true);
    expect(f.handlers.currentTurnId()).toBeNull();
    expect(f.handlers.onSteer("go", { turnId: "run-0" })).toBe("refused_stale_turn");
    expect(f.run).not.toHaveBeenCalled();
    expect(f.handlers.onSteer("go")).toBe("written");
    expect(f.handlers.currentTurnId()).toBe("run-1");
    expect(f.bridge.emitTurn).toHaveBeenLastCalledWith("run-1");
    expect(f.handlers.onSteer("more", { turnId: "run-1" })).toBe("refused_busy");
    f.sandbox.stopsRunning = 1;
    expect(f.handlers.onSteer("more")).toBe("refused_not_running");
    expect(f.run).toHaveBeenCalledOnce();
    f.bridge.emitTurn.mockClear();
    f.bridge.options.onRegistered!();
    expect(f.bridge.emitTurn).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it("a message the computer could not start is refused, and what its owner was typing stays", async () => {
    const f = await live();
    f.run.mockImplementation(() => {});
    f.field.value = "my own draft";
    expect(f.handlers.onSteer("go")).toBe("refused_program");
    expect(f.field.value).toBe("my own draft");
    expect(f.sandbox.nextDispatchRemote).toBe(false);
  });

  it("a Stop is signalled once the signals are out, before the steps are confirmed, and what may go on is said", async () => {
    const f = await live();
    f.killEverything.mockImplementation(() => new Promise(() => {}));
    f.sandbox.dispatching = true;
    expect(await f.handlers.onKill()).toBe("signalled");
    expect(f.killEverything).toHaveBeenCalledExactlyOnceWith(f.decorated, {
      failedNative: "kill.failedNative", failedComputer: "kill.failedComputer", failedBrowser: "kill.failedBrowser", mayFinish: "chat.stopped" });
    f.sandbox.dispatching = false;
    await f.handlers.onKill();
    expect(f.killEverything.mock.calls[1]![1]).toMatchObject({ mayFinish: undefined });
    await f.stop();
    expect(await f.handlers.onKill()).toBe("refused_not_running");
    expect(f.killEverything).toHaveBeenCalledTimes(2);
  });

  it("off: a message and a Stop are handled as before", async () => {
    const f = await live(false);
    f.run.mockImplementation(() => {});
    expect(f.bridge.options.receipts).toBe(false);
    expect(f.handlers.onSteer("go")).toBeUndefined();
    expect(f.field.value).toBe("go");
    f.bridge.options.onRegistered!();
    expect(f.bridge.emitTurn).not.toHaveBeenCalled();
    expect(f.sandbox.createRelayTransport).toHaveBeenCalledExactlyOnceWith({ cfg: f.cfg });
  });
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

/** As much of a document as the sealed part of the settings uses. */
class El {
  children: El[] = []; own = ""; className = ""; hidden = false; disabled = false; value = "";
  attrs = new Map<string, string>(); handlers: Record<string, () => void> = {};
  get textContent(): string { return this.hidden ? "" : this.own + this.children.map(c => c.textContent).join(" "); }
  set textContent(text: string) { this.children = []; this.own = text; }
  append(...nodes: El[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: El[]) { this.children = nodes; this.own = ""; }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  addEventListener(name: string, fn: () => void) { this.handlers[name] = fn; }
  focus() {}
  all(): El[] { return this.children.flatMap(c => [c, ...c.all()]); }
}

describe("a sealed Companion on a computer that is not connected", () => {
  beforeEach(() => { vi.stubGlobal("document", { createElement: () => new El() }); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const t = makeT("en");
  const wants = "the server asks for the code from the e-mail";
  /** Native: the key exists only after a yes to `computer_executor_connect`. */
  function sealed(answer: (args: Record<string, unknown>) => unknown, forget: () => unknown = () => null) {
    const f = fixture();
    let open = true;
    const native = { connected: false };
    const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      if (cmd === "computer_executor_connect") {
        const yes = await answer(args);
        if (yes) native.connected = true;
        return yes;
      }
      if (cmd === "computer_executor_forget") {
        const left = await forget();
        if (left === "removed" || left === "unconfirmed") native.connected = false;
        return left;
      }
      if (cmd !== "relay_sealed_identity") return undefined;
      if (!native.connected) throw NOT_CONNECTED;
      return { computerId: "c1", keyId: "k1", publicKey: "04" + "ab".repeat(64) };
    });
    const part = mountSealedRelay(invoke, () => "en", { getItem: () => null, setItem: () => {} }, () => open, t, () => void f.stop());
    f.sandbox.sealedCompanion = part;
    const root = part.element as unknown as El;
    return { ...f, native, asked: () => invoke.mock.calls.filter(([cmd]) => cmd === "computer_executor_connect"), text: () => root.textContent, root,
      invoke, close: async () => { open = false; await f.dispose(); } };
  }
  const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

  it("yes: asks natively once, then starts", async () => {
    const f = sealed(() => true);
    await f.start();
    expect(f.asked()).toHaveLength(1);
    expect(f.asked()[0][1]).not.toHaveProperty("code");
    expect(f.bridge()).toBe(f.bridges[0]);
    expect(f.status.textContent).toBe("settings.companionOn");
    expect(f.text()).not.toContain(t("callerGrants.hereNot"));
    expect(f.text()).not.toContain(sealedTexts("en").again); // it started with this very press
    await f.stop(); await f.start();
    expect(f.asked()).toHaveLength(1);
  });

  const forgetButton = (f: { root: El }) => f.root.all().find(n => n.own === t("computer.work.forget"));
  it("forget this computer: a no changes nothing, a yes ends the session and the next start asks natively again", async () => {
    let left: string | null = null;
    const f = sealed(() => true, () => left);
    await f.start();
    forgetButton(f)!.handlers.click(); await settle();
    expect(f.bridge()).toBe(f.bridges[0]);
    left = "removed";
    forgetButton(f)!.handlers.click(); await settle();
    expect(f.bridge()).toBeNull();
    expect(f.bridges[0].stop).toHaveBeenCalledTimes(1);
    expect(f.text()).toContain(t("computer.work.forgotten"));
    expect(f.text()).toContain(t("callerGrants.hereNot"));
    expect(forgetButton(f)).toBeUndefined();
    await f.start();
    expect(f.asked()).toHaveLength(2);
    expect(f.text()).not.toContain(t("computer.work.forgotten"));
  });

  it("forget this computer: it is there before a start, and says what the server did not confirm or native refused", async () => {
    let left: () => unknown = () => "nothing";
    const f = sealed(() => true, () => left());
    forgetButton(f)!.handlers.click(); await settle();
    expect(f.text()).toContain(t("computer.work.noKey"));
    await f.start();
    left = () => { throw "another step is in progress on this computer"; };
    forgetButton(f)!.handlers.click(); await settle();
    expect(f.text()).toContain(t("computer.work.busy"));
    expect(f.bridge()).toBe(f.bridges[0]);
    left = () => { throw "no safe credential store on this computer"; };
    forgetButton(f)!.handlers.click(); await settle();
    expect(f.text()).toContain(t("computer.work.forgetFailed"));
    left = () => "unconfirmed";
    forgetButton(f)!.handlers.click(); await settle();
    expect(f.text()).toContain(t("computer.work.forgetLater"));
    expect(f.bridge()).toBeNull();
    expect(forgetButton(f)).toBeDefined(); // asking again finishes it
  });

  it("forgetting and starting never overlap", async () => {
    const answer = delayed<string>();
    const question = delayed<boolean>();
    const f = sealed(() => question.promise, () => answer.promise);
    const button = forgetButton(f)!;
    button.handlers.click();
    await f.start();
    expect(f.asked()).toHaveLength(0);
    answer.resolve("removed"); await settle();
    const pending = f.start(); await settle();
    button.handlers.click(); await settle();
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "computer_executor_forget")).toHaveLength(1);
    question.resolve(true); await pending;
    expect(f.bridge()).toBe(f.bridges[0]);
  });

  it("the hint for the second press is written in every language", () => {
    expect(new Set(LOCALES.map(l => sealedTexts(l).again)).size).toBe(LOCALES.length);
  });

  it("no: nothing is connected or started, the screen says why, and the next press asks again", async () => {
    let yes = false;
    const f = sealed(() => yes);
    await f.start();
    expect(f.asked()).toHaveLength(1);
    expect(f.native.connected).toBe(false);
    expect(f.bridges).toHaveLength(0);
    expect(f.status.textContent).toBe("settings.companionOff");
    expect(f.toggle.disabled).toBe(false);
    expect(f.text()).toContain(t("callerGrants.hereNot"));
    yes = true;
    await f.start();
    expect(f.asked()).toHaveLength(2);
    expect(f.status.textContent).toBe("settings.companionOn");
  });

  it.each(["yes", "no"])("closed window: a late %s starts nothing", async late => {
    const question = delayed<boolean>();
    const f = sealed(() => question.promise);
    const pending = f.start();
    await settle();
    expect(f.toggle.disabled).toBe(true); // one question at a time
    await f.close();
    question.resolve(late === "yes");
    await pending;
    expect(f.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["relay_sealed_identity", "computer_executor_connect"]);
    expect(f.bridges).toHaveLength(0);
    expect(f.bridge()).toBeNull();
  });

  it.each(["closed window", "logout"])("%s before native answered: the question is not even asked", async boundary => {
    const f = sealed(() => true);
    const pending = f.start();
    if (boundary === "logout") { invalidateSession(f.cfg); f.cfg.token = undefined; } else await f.close();
    await pending;
    expect(f.asked()).toHaveLength(0);
    expect(f.bridges).toHaveLength(0);
  });

  it("asks for the code from the e-mail when the server wants it, and starts only with the next press", async () => {
    const f = sealed(args => { if (!args.code) throw wants; return true; });
    await f.start();
    expect(f.bridges).toHaveLength(0);
    expect(f.text()).toContain(t("enroll.why"));
    const digits = String(Date.now()).slice(-8);
    f.root.all().find(n => n.attrs.get("aria-label") === t("enroll.label"))!.value = digits;
    f.root.all().find(n => n.own === t("enroll.connect"))!.handlers.click();
    await settle();
    expect(f.asked().at(-1)?.[1]).toMatchObject({ code: digits });
    expect(f.text()).toContain(t("enroll.done"));
    expect(f.text()).not.toContain(t("callerGrants.hereNot"));
    expect(f.text()).toContain(sealedTexts("en").again); // nothing started, and the screen says what is missing
    expect(f.bridges).toHaveLength(0);
    await f.start();
    expect(f.text()).not.toContain(sealedTexts("en").again);
    expect(f.status.textContent).toBe("settings.companionOn");
    expect(f.text()).not.toContain(t("enroll.done"));
  });

  it.each(["question", "last read"])("Stop everything during the %s: a yes starts nothing", async when => {
    const question = delayed<boolean>();
    const f = sealed(() => question.promise);
    const pending = f.start();
    await settle();
    if (when === "question") f.sandbox.stopEpoch = 1;
    else f.invoke.mockImplementationOnce(async () => { f.sandbox.stopEpoch = 1; return { computerId: "c1", keyId: "k1", publicKey: "04" + "ab".repeat(64) }; });
    question.resolve(true);
    await pending;
    expect(f.bridges).toHaveLength(0);
    expect(f.status.textContent).toBe("settings.companionOff");
    expect(f.toggle.disabled).toBe(false);
  });

  it("logout while the question is open: a late yes starts nothing", async () => {
    const question = delayed<boolean>();
    const f = sealed(() => question.promise);
    const pending = f.start();
    await settle();
    invalidateSession(f.cfg); f.cfg.token = undefined;
    question.resolve(true);
    await pending;
    expect(f.bridges).toHaveLength(0);
  });

  it("a press while a code is on its way neither asks again nor loses the answer", async () => {
    const answer = delayed<boolean>();
    const f = sealed(args => { if (!args.code) throw wants; return answer.promise; });
    await f.start();
    f.root.all().find(n => n.attrs.get("aria-label") === t("enroll.label"))!.value = String(Date.now()).slice(-8);
    f.root.all().find(n => n.own === t("enroll.connect"))!.handlers.click();
    await f.start();
    expect(f.asked()).toHaveLength(2);
    answer.resolve(true);
    await settle();
    expect(f.text()).toContain(t("enroll.done"));
    expect(f.text()).not.toContain(t("callerGrants.hereNot"));
  });

  it("another failure is no reason to ask", async () => {
    const f = sealed(() => true);
    f.invoke.mockRejectedValueOnce("not signed in");
    await f.start();
    expect(f.asked()).toHaveLength(0);
    expect(f.status.textContent).toBe("settings.companionErr");
  });

  it("native reads the key for Companion and never makes one", () => {
    const rust = readFileSync(new URL("../../src-tauri/src/relay_sealed.rs", import.meta.url), "utf8");
    expect(rust).toContain("key::enrolled(backend, owner)?.ok_or(key::NOT_CONNECTED)?");
    expect(rust).not.toMatch(/key::enroll(_with)?\(|\.identity\(/);
  });
});
