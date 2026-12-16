import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputerPane, type ComputerStatus } from "../computer-pane";
import { makeT } from "../i18n";

class NodeStub {
  children: NodeStub[] = [];
  handlers = new Map<string, () => void>();
  className = ""; hidden = false; textContent = ""; src?: string;
  constructor(readonly tag: string) {}
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: NodeStub[]) { this.children = nodes; }
  setAttribute() {}
  removeAttribute(name: string) { if (name === "src") delete this.src; }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
const app = { bundleId: "com.example.notes", name: "Notes" };
const image = { ok: true, png: "synthetic", width: 1, height: 1 };
const approved = { ok: true, token: "synthetic" } as const;
function deferred<T>() {
  let resolve!: (t: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function setup() {
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) });
  const state: ComputerStatus = {
    supported: true, accessibility: true, screenRecording: true,
    apps: [{ ...app, blocked: null }], allowApps: [app.bundleId],
    session: { id: "one", actions: 0, maxActions: 50, remainingSecs: 30, readGranted: false },
  };
  const dispatch = vi.fn(async () => image);
  const status = vi.fn(async () => structuredClone(state));
  const stop = vi.fn(async () => { state.session = null; });
  const gate = vi.fn(async () => approved);
  const pane = createComputerPane({ t: makeT("en"), gate, invoke: async cmd => {
    if (cmd === "computer_status") return status();
    if (cmd === "computer_session_stop") return stop();
    if (cmd === "computer_dispatch") return dispatch();
    throw new Error(cmd);
  } });
  await pane.refresh();
  const root = pane.element as unknown as NodeStub;
  const shot = root.all().find(n => n.tag === "img")!;
  const clickStop = () => root.all().find(n => n.className.includes("cc-stop"))!.handlers.get("click")!();
  return { pane, state, shot, clickStop, dispatch, gate, status, stop, root };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("computer pane preview lifetime", () => {
  it("erases displayed data immediately on Stop even before the host responds", async () => {
    const { pane, shot, clickStop, stop } = await setup();
    const wait = deferred<void>();
    stop.mockReturnValueOnce(wait.promise);
    await pane.screenshot(app);
    expect(shot.src).toContain(image.png);
    clickStop();
    expect(shot.hidden).toBe(true);
    expect(shot.src).toBeUndefined();
    expect(pane.session.id).toBe("");
    wait.resolve();
  });
  it("does not dispatch a late approval into a new session", async () => {
    const { pane, state, gate, dispatch } = await setup();
    const wait = deferred<typeof approved>();
    gate.mockReturnValueOnce(wait.promise);
    const pending = pane.screenshot(app);
    state.session!.id = "two";
    await pane.refresh();
    wait.resolve(approved);
    await pending;
    expect(dispatch).not.toHaveBeenCalled();
    expect(pane.session).toEqual({ id: "two", readGranted: false });
  });
  it("discards a pending image when the host reports a different session on completion", async () => {
    const { pane, state, shot } = await setup();
    state.session!.id = "two";
    await pane.screenshot(app);
    expect(shot.src).toBeUndefined();
    expect(pane.session).toEqual({ id: "two", readGranted: false });
  });
  it.each(["unsupported", "permission", "allowlist", "expired", "status failure", "ended"])("clears the last preview on %s", async reason => {
    const { state, pane, shot, status } = await setup();
    await pane.screenshot(app);
    expect(shot.hidden).toBe(false);
    if (reason === "unsupported") state.supported = false;
    if (reason === "permission") state.screenRecording = false;
    if (reason === "allowlist") state.allowApps = [];
    if (reason === "expired") state.session!.remainingSecs = 0;
    if (reason === "status failure") status.mockRejectedValueOnce(new Error("offline"));
    if (reason === "ended") state.session = null;
    await pane.refresh();
    expect(shot.hidden).toBe(true);
    expect(shot.src).toBeUndefined();
  });
  it("drops a dispatched result after disposal without changing the host session", async () => {
    const { pane, shot, dispatch, stop, state } = await setup();
    state.session!.readGranted = true;
    await pane.refresh();
    const wait = deferred<typeof image>();
    dispatch.mockReturnValueOnce(wait.promise);
    const pending = pane.screenshot(app);
    expect(dispatch).toHaveBeenCalledOnce();
    pane.dispose();
    wait.resolve(image);
    await pending;
    expect(shot.src).toBeUndefined();
    expect(stop).not.toHaveBeenCalled();
  });
  it("expires the preview even when there is no subsequent refresh", async () => {
    vi.useFakeTimers();
    const { pane, shot, root } = await setup();
    await pane.screenshot(app);
    expect(shot.hidden).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(root.all().some(n => n.textContent === "Start session")).toBe(true);
    expect(shot.src).toBeUndefined();
    expect(pane.session.id).toBe("");
  });
  it("requires an applied status after dispatch even when a new refresh is pending", async () => {
    const { pane, shot, state, status } = await setup();
    const old = deferred<ComputerStatus>();
    const fresh = deferred<ComputerStatus>();
    const started = deferred<void>();
    status.mockImplementationOnce(() => { started.resolve(); return old.promise; }).mockReturnValueOnce(fresh.promise);
    const result = pane.screenshot(app);
    await started.promise;
    const current = pane.refresh();
    old.resolve({ ...state, session: null });
    await result;
    expect(shot.src).toBeUndefined();
    fresh.resolve(structuredClone(state));
    await current;
    expect(shot.src).toBeUndefined();
  });
  it("retires a session when the final action is used", async () => {
    const { pane, shot, state, root } = await setup();
    state.session!.actions = state.session!.maxActions;
    await pane.screenshot(app);
    expect(shot.src).toBeUndefined();
    expect(pane.session.id).toBe("");
    expect(root.all().some(n => n.textContent === "Start session")).toBe(true);
  });
  it("ignores an old status response after Stop", async () => {
    const { status, pane, state, clickStop } = await setup();
    const wait = deferred<ComputerStatus>();
    const old = structuredClone(state);
    status.mockReturnValueOnce(wait.promise);
    const pending = pane.refresh();
    clickStop();
    await pane.refresh();
    wait.resolve(old);
    await pending;
    expect(pane.session.id).toBe("");
  });
});
