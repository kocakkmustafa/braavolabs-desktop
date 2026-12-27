import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrialScreen, TRIAL_ANSWER_MS, TRIAL_POLL_MS, trialStatus, type TrialStatus } from "../computer-trial";
import type { Translator } from "../i18n";

// The words themselves are checked by the i18n tests.
const t = ((key: string, params?: Record<string, unknown>) => (params ? `${key} ${Object.values(params).join(" ")}` : key)) as unknown as Translator;
class NodeStub {
  children: NodeStub[] = [];
  handlers = new Map<string, () => void>();
  disabled = false; checked = false; hidden = false; className = ""; type = ""; title = ""; textContent = "";
  constructor(readonly tag: string) {}
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  setAttribute() {}
  focus() { (document as unknown as { activeElement?: NodeStub }).activeElement = this; }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  /** What a person sees: nothing of a hidden part. */
  seen(): NodeStub[] { return this.hidden ? [] : [this, ...this.children.flatMap(n => n.seen())]; }
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const RUN = { name: "Demo", bundleId: "com.acme.demo", network: false, remainingSecs: 599 };

function setup(control = "one") {
  const native: TrialStatus = { available: true, network: false, run: null, ended: null };
  const act = {
    app_trial_start: async (): Promise<unknown> => { native.run = { ...RUN }; return native.run; },
    app_trial_stop: async (): Promise<unknown> => { native.run = null; native.ended = "stopped"; return undefined; },
    app_trial_network: async (args?: Record<string, unknown>): Promise<unknown> => { native.network = !!args?.on; return native.network; },
  };
  const session: { control: string | undefined } = { control };
  const after = vi.fn();
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => cmd === "app_trial_status" ? structuredClone(native) : act[cmd as keyof typeof act](args));
  const screen = createTrialScreen({ t, invoke, after, now: () => 5, control: () => session.control });
  const root = screen.element as unknown as NodeStub;
  const find = (tag: string, text = "") => root.seen().find(n => n.tag === tag && n.textContent === text);
  const press = async (text: string) => { const b = find("button", text)!; if (!b.disabled) b.handlers.get("click")!(); await flush(); };
  const box = () => find("input")!;
  const calls = (cmd: string) => invoke.mock.calls.filter(c => c[0] === cmd);
  return { native, act, session, after, invoke, screen, root, find, press, box, calls, text: () => root.seen().map(n => n.textContent).join("\n") };
}
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) }); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("trying the app the agent builds", () => {
  it("is hidden in a build that cannot start one", async () => {
    const s = setup();
    s.native.available = false;
    await s.screen.refresh();
    expect(s.root.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * TRIAL_POLL_MS);
    expect(s.invoke).toHaveBeenCalledTimes(1);
  });

  it("starts, shows the time left, and stops", async () => {
    const s = setup();
    await s.screen.refresh();
    await s.press("computer.trial.start");
    // The page names no app: the user chooses it natively.
    expect(s.calls("app_trial_start")).toEqual([["app_trial_start", { controlId: "one", ts: 5 }]]);
    expect(s.after).toHaveBeenCalledTimes(1);
    expect(s.text()).toContain("computer.trial.running Demo 9 59");
    expect(s.find("button", "computer.trial.start")).toBeUndefined();
    s.native.run!.remainingSecs = 61;
    await vi.advanceTimersByTimeAsync(TRIAL_POLL_MS);
    expect(s.text()).toContain("computer.trial.running Demo 1 01");
    await s.press("computer.trial.stop");
    expect(s.text()).toContain("computer.trial.ended.stopped");
    expect(s.find("button", "computer.trial.stop")).toBeUndefined();
    expect(s.after).toHaveBeenCalledTimes(2);
    const before = s.invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * TRIAL_POLL_MS);
    expect(s.invoke).toHaveBeenCalledTimes(before);
  });

  it.each(["time", "session", "closed", "frozen"] as const)("says that it ended by itself: %s", async ended => {
    const s = setup();
    await s.screen.refresh();
    await s.press("computer.trial.start");
    s.native.run = null; s.native.ended = ended;
    await vi.advanceTimersByTimeAsync(TRIAL_POLL_MS);
    expect(s.text()).toContain(`computer.trial.ended.${ended}`);
    expect(s.after).toHaveBeenCalledTimes(2);
  });

  it("tells about an app that closed before the first answer", async () => {
    const s = setup();
    s.act.app_trial_start = async () => { s.native.ended = "closed"; return { ...RUN }; };
    await s.screen.refresh();
    await s.press("computer.trial.start");
    expect(s.text()).toContain("computer.trial.ended.closed");
    expect(s.after).toHaveBeenCalledTimes(2);
  });

  it("the pane reads the name of the app once more after the start", async () => {
    const s = setup();
    await s.screen.refresh();
    await s.press("computer.trial.start");
    await vi.advanceTimersByTimeAsync(6 * TRIAL_POLL_MS);
    expect(s.after).toHaveBeenCalledTimes(2);
  });

  it("the keyboard goes on at the button that took the place of the pressed one", async () => {
    const s = setup();
    await s.screen.refresh();
    s.find("button", "computer.trial.start")!.focus();
    await s.press("computer.trial.start");
    expect(document.activeElement).toBe(s.find("button", "computer.trial.stop"));
    await s.press("computer.trial.stop");
    expect(document.activeElement).toBe(s.find("button", "computer.trial.start"));
  });

  it("Stop the app waits for nothing that hangs here, and has a limit itself", async () => {
    const s = setup();
    await s.screen.refresh();
    await s.press("computer.trial.start");
    s.act.app_trial_network = () => new Promise(() => undefined);
    s.box().handlers.get("change")!(); // never answered
    await flush();
    expect(s.box().disabled).toBe(true);
    s.act.app_trial_stop = () => new Promise(() => undefined);
    await s.press("computer.trial.stop");
    expect(s.calls("app_trial_stop")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TRIAL_ANSWER_MS);
    expect(s.text()).toContain("computer.trial.stillThere");
    // It can be pressed again, and native's "still there" is said too.
    s.act.app_trial_stop = async () => false;
    await s.press("computer.trial.stop");
    expect(s.calls("app_trial_stop")).toHaveLength(2);
    expect(s.text()).toContain("computer.trial.stillThere");
    s.act.app_trial_stop = async () => { s.native.run = null; s.native.ended = "stopped"; return true; };
    await s.press("computer.trial.stop");
    expect(s.text()).toContain("computer.trial.ended.stopped");
    expect(s.text()).not.toContain("computer.trial.stillThere");
  });
  it("a stop that fails is not called a failed start", async () => {
    const s = setup();
    await s.screen.refresh();
    await s.press("computer.trial.start");
    s.act.app_trial_stop = async () => { throw new Error("x"); };
    await s.press("computer.trial.stop");
    expect(s.text()).toContain("computer.failed");
    expect(s.text()).not.toContain("computer.trial.failed");
  });

  it("needs a control session", async () => {
    const s = setup();
    s.session.control = undefined;
    await s.screen.refresh();
    expect(s.find("button", "computer.trial.start")!.disabled).toBe(true);
    expect(s.text()).toContain("computer.trial.needSession");
    s.session.control = "two";
    s.screen.update();
    expect(s.find("button", "computer.trial.start")!.disabled).toBe(false);
    expect(s.text()).not.toContain("computer.trial.needSession");
  });

  it("a no in the native question changes nothing and is no error", async () => {
    const s = setup();
    s.act.app_trial_start = async () => null;
    s.act.app_trial_network = async () => false;
    await s.screen.refresh();
    await s.press("computer.trial.start");
    s.box().checked = true;
    s.box().handlers.get("change")!();
    await flush();
    expect(s.box().checked).toBe(false);
    expect(s.after).not.toHaveBeenCalled();
    expect(s.root.seen().some(n => n.className === "cp-error")).toBe(false);
  });

  it("the network setting is off until native says it is on", async () => {
    const s = setup();
    await s.screen.refresh();
    expect(s.box().checked).toBe(false);
    s.box().checked = true;
    s.box().handlers.get("change")!();
    await flush();
    expect(s.calls("app_trial_network")).toEqual([["app_trial_network", { on: true, ts: 5 }]]);
    expect(s.box().checked).toBe(true);
  });

  it.each([
    ["the trial app must be inside the Developer folder of your home folder", "place"],
    ["a symbolic link cannot be a trial app", "place"],
    ["hidden folders cannot hold a trial app", "place"],
    ["computer control changed or expired", "needSession"],
    ["start a computer-control session first", "needSession"],
    ["this app is already open; close it first", "open"],
    ["launch failed: x", "failed"],
  ])("says why it did not start: %s", async (message, key) => {
    const s = setup();
    s.act.app_trial_start = async () => { throw message; };
    await s.screen.refresh();
    await s.press("computer.trial.start");
    expect(s.text()).toContain(`computer.trial.${key}`);
    expect(s.find("button", "computer.trial.start")!.disabled).toBe(false);
  });

  it("asks once while an answer is out", async () => {
    const s = setup();
    let answer!: (v: unknown) => void;
    s.act.app_trial_start = () => new Promise(done => { answer = done; });
    await s.screen.refresh();
    await s.press("computer.trial.start");
    await s.press("computer.trial.start");
    expect(s.calls("app_trial_start")).toHaveLength(1);
    answer(null);
    await flush();
    expect(s.find("button", "computer.trial.start")!.disabled).toBe(false);
  });

  it("asks no more once the pane is gone", async () => {
    const s = setup();
    await s.screen.refresh();
    await s.press("computer.trial.start");
    const before = s.invoke.mock.calls.length;
    s.screen.dispose();
    await vi.advanceTimersByTimeAsync(5 * TRIAL_POLL_MS);
    expect(s.invoke).toHaveBeenCalledTimes(before);
  });

  it("refuses an answer it cannot read", () => {
    const good = { available: true, network: false, run: null, ended: null };
    expect(trialStatus(good)).toEqual(good);
    for (const bad of [null, {}, { ...good, available: 1 }, { ...good, network: undefined }, { ...good, ended: "other" }, { ...good, run: { ...RUN, remainingSecs: "9" } }, { ...good, run: undefined }]) {
      expect(() => trialStatus(bad)).toThrow();
    }
  });
});
