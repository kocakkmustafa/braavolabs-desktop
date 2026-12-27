import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config";
import { createLookReport, LOOK_EVENT, looksOn } from "../computer-look";
import { createComputerPane, type ComputerStatus } from "../computer-pane";
import { waitingSteps } from "../computer-steps";
import { createWorkScreen, FOLLOW_MS, type StepResult } from "../computer-work";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import { chatPanel } from "../run-chat-ui";

let focused: NodeStub | undefined;
class NodeStub {
  children: NodeStub[] = [];
  handlers = new Map<string, () => void>();
  attrs: Record<string, string> = {};
  style = {};
  disabled = false; hidden = false; checked = false; className = ""; textContent = ""; type = ""; value = ""; alt = ""; tabIndex = 0; src?: string;
  constructor(readonly tag: string) {}
  get lastElementChild(): NodeStub | null { return this.children.at(-1) ?? null; }
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: NodeStub[]) { this.children = nodes; }
  contains(node: NodeStub) { return this.all().includes(node); }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  removeAttribute(name: string) { if (name === "src") delete this.src; }
  focus() { focused = this; }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
beforeEach(() => {
  focused = undefined;
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag), get activeElement() { return focused; } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const t = makeT("en");
const settle = () => vi.advanceTimersByTimeAsync(0);
const NOTES = "com.example.notes";
const row = (stepId: string, over: object = {}) => ({ runId: `r-${stepId}`, stepId, task: "Try the app", step: "Look at it", app: NOTES, op: "picture", ...over });
const flags = (...on: string[]) => vi.stubGlobal("localStorage", { getItem: (k: string) => (on.some(f => k === `bv.flags.${f}`) ? "1" : null) });
const words = (root: NodeStub) => root.all().map(n => n.textContent).join("\n");

/** Fake native: `offers` is what waits now, `see` answers a look. */
function screen(opts: { look?: boolean } = {}) {
  const native = {
    offers: [row("one")] as unknown[],
    see: (async () => "picture") as (args: { step: { stepId: string }; follow: boolean }) => Promise<unknown>,
    control: "ctl" as string | undefined,
    name: "Notes" as string | null,
    start: (async () => "applied") as (signal: AbortSignal) => Promise<StepResult>,
  };
  const calls: Array<[string, unknown?]> = [];
  let tell: (e: { payload: unknown }) => void = () => undefined;
  const quiet = vi.fn(), opened = vi.fn(), listen = vi.fn(async (_event: string, on: typeof tell) => { tell = on; return quiet; });
  const work = createWorkScreen({
    t, now: () => 7, outside: true, askHere: async () => undefined, appName: () => native.name,
    invoke: async (cmd, ...args) => {
      calls.push([cmd, ...args]);
      if (cmd === "computer_executor_offers") return native.offers;
      if (cmd === "computer_executor_see") return native.see(args[0] as never);
      return undefined;
    },
    start: async (_app, step, signal) => { calls.push(["start", step.stepId]); return native.start(signal); },
    ...(opts.look === false ? {} : { look: { control: () => native.control, opened, listen } }),
  });
  const root = work.element as unknown as NodeStub;
  const starts = () => root.all().filter(n => n.tag === "button" && n.textContent === t("computer.work.start"));
  const cancel = root.all().find(n => n.textContent === t("computer.work.cancel"))!;
  const press = async (b: NodeStub) => { b.handlers.get("click")!(); await settle(); };
  const status = () => root.all().find(n => n.attrs.role === "status")!.textContent;
  const seen = () => calls.filter(c => c[0] === "computer_executor_see").map(c => c[1] as { controlId: string; step: { stepId: string }; follow: boolean });
  const stops = () => calls.filter(c => c[0] === "computer_executor_stop").length;
  const tick = () => vi.advanceTimersByTimeAsync(FOLLOW_MS);
  /** The first look was started here and went well. */
  const following = async () => { await work.refresh(); await press(starts()[0]); expect(seen()).toHaveLength(1); native.offers = []; };
  return { native, work, calls, root, starts, cancel, press, status, seen, stops, tick, following, opened, listen, quiet, tell: (used: number, app = NOTES) => tell({ payload: { app, used, of: 12 } }) };
}
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

describe("a pane that is not on the screen", () => {
  it("looks at nothing until it is there again", async () => {
    const f = screen();
    await f.following();
    f.native.offers = [row("two")];
    for (const hide of [(on: boolean) => { f.root.hidden = on; }, (on: boolean) => { (f.root.style as { display?: string }).display = on ? "none" : ""; }]) {
      hide(true);
      const before = f.calls.length;
      await f.tick(); await f.tick();
      expect(f.calls).toHaveLength(before);
      hide(false);
    }
    await f.tick();
    expect(f.seen().at(-1)).toMatchObject({ step: { stepId: "two" }, follow: true });
  });
});

describe("a step that may have happened", () => {
  it("stays on the screen while looks go on by themselves", async () => {
    const f = screen();
    await f.following();
    f.native.start = async () => "unconfirmed";
    f.native.offers = [row("act", { op: "key" })];
    await f.work.refresh();
    await f.press(f.starts()[0]);
    const unsure = f.status();
    expect(unsure).not.toBe("");
    f.native.offers = [row("two")];
    let during = "";
    f.native.see = async () => { f.tell(2); during = f.status(); return "picture"; };
    await f.tick();
    expect(during).toBe(`${unsure} ${t("computer.look.looking", { used: "2", of: "12" })}`);
  });
});

describe("an opening that is stopped", () => {
  it("says so and reads again whether an app runs", async () => {
    const f = screen(), answer = deferred<string>();
    f.native.offers = [row("one", { op: "open" })];
    f.native.see = () => answer.promise;
    await f.work.refresh();
    await f.press(f.starts()[0]);
    await f.press(f.cancel);
    answer.resolve("not_shown");
    await settle();
    expect(f.status()).toBe(t("computer.look.openStopped", { app: "Notes" }));
    expect(f.opened).toHaveBeenCalledTimes(1);
  });
});

describe("the offers", () => {
  it("knows the two asks only when it asked for them", () => {
    expect(waitingSteps([row("one"), row("two", { op: "open" })])).toMatchObject([{ op: null, app: null }, { op: null, app: null }]);
    expect(waitingSteps([row("one"), row("two", { op: "open" }), row("x", { op: "shell" })], true)).toMatchObject([{ op: "picture", app: NOTES }, { op: "open", app: NOTES }, { op: null, app: null }]);
  });
  it("without looks: asked as before, not startable, and nothing follows", async () => {
    const f = screen({ look: false });
    await f.work.refresh();
    expect(f.calls).toEqual([["computer_executor_offers"]]);
    expect(f.starts()[0].disabled).toBe(true);
    await f.press(f.starts()[0]);
    await f.tick();
    expect(f.calls).toHaveLength(1);
  });
  it("needs a session, and for a picture the running app; an app to be opened is in no list yet", async () => {
    const f = screen();
    f.native.offers = [row("one"), row("two", { op: "open" })];
    f.native.name = null;
    await f.work.refresh();
    expect(f.calls).toEqual([["computer_executor_offers", { looks: true }]]);
    expect(f.starts().map(b => b.disabled)).toEqual([true, false]);
    expect(words(f.root)).toContain(t("computer.look.trial"));
    expect(words(f.root)).toContain(t("computer.work.open", { app: NOTES }));
    await f.press(f.starts()[0]);
    expect(f.seen()).toEqual([]);
    f.native.control = undefined;
    f.work.update();
    expect(f.starts().every(b => b.disabled)).toBe(true);
    expect(words(f.root)).toContain(t("computer.trial.needSession"));
  });
});

describe("a look the user starts", () => {
  it("names the step and that somebody pressed start, and says what follows", async () => {
    const f = screen();
    await f.work.refresh();
    await f.press(f.starts()[0]);
    expect(f.seen()).toEqual([{ controlId: "ctl", step: { runId: "r-one", stepId: "one", app: NOTES, op: "picture", step: "Look at it" }, follow: false }]);
    expect(f.status()).toBe(`${t("computer.look.sent", { app: "Notes" })} ${t("computer.look.goesOn")}`);
    expect(f.cancel.hidden).toBe(false);
    expect(f.starts()).toEqual([]);
  });
  it.each<[string, string, string]>([
    ["picture", "declined", "look.declined"], ["picture", "not_shown", "look.notShown"], ["picture", "no_picture_unread", "look.noPicture"], ["picture", "no_picture", "look.unknown"],
    ["picture", "no_picture_permission", "look.noPermission"], ["picture", "no_picture_password", "look.noPassword"], ["picture", "no_picture_window", "look.noWindow"], ["picture", "no_picture_other_window", "look.noOtherWindow"],
    ["picture", "no_picture_changed", "look.changedMeanwhile"], ["picture", "no_picture_capture", "look.noCapture"], ["picture", "no_picture_ended", "look.overBefore"], ["picture", "no_picture_too_long", "look.tooLong"], ["picture", "no_picture_no_answer", "look.noAnswer"], ["open", "no_picture_no_answer", "look.notOpened"],
    ["picture", "else", "look.unknown"], ["open", "opened", "look.opened"], ["open", "declined", "look.openDeclined"],
    ["open", "not_shown", "look.notOpened"], ["open", "else", "work.unknown"],
  ])("%s that ended as %s", async (op, end, key) => {
    const f = screen();
    f.native.offers = [row("one", { op })];
    f.native.see = async () => end;
    await f.work.refresh();
    await f.press(f.starts()[0]);
    expect(f.status()).toBe(t(`computer.${key}`, { app: "Notes" }));
    expect(f.cancel.hidden).toBe(true);
    expect(f.opened).toHaveBeenCalledTimes(end === "opened" ? 1 : 0);
    await f.tick();
    expect(f.calls.filter(c => c[0] === "computer_executor_offers")).toHaveLength(1); // nothing follows
  });
  it.each([["looks are off in this build", "work.off"], ["the server refused the answer", "work.notTaken"], ["another step is in progress on this computer", "work.busy"], ["the server refused the claim", "work.gone"], ["this look needs a yes on this computer first", "work.needsYes"], ["the server did not answer", "look.unknown"], ["something new", "look.unknown"]])("refused: %s", async (error, key) => {
    const f = screen();
    f.native.see = async () => { throw error; };
    await f.work.refresh();
    await f.press(f.starts()[0]);
    expect(f.status()).toBe(t(`computer.${key}`, { app: "Notes" }));
  });
  it("Stop takes the question away, and nothing follows, also when the picture was already sent", async () => {
    for (const [end, key] of [["no_picture_ended", "look.stopped"], ["picture", "look.sent"]]) {
      const f = screen(), answer = deferred<string>();
      f.native.see = () => answer.promise;
      await f.work.refresh();
      await f.press(f.starts()[0]);
      expect(f.status()).toBe(t("computer.look.asking"));
      await f.press(f.cancel);
      expect(f.stops()).toBe(1);
      answer.resolve(end);
      await settle();
      expect(f.status()).toBe(t(`computer.${key}`, { app: "Notes" }));
      await f.tick();
      expect(f.seen()).toHaveLength(1);
    }
  });
  it("keeps the keyboard: at Stop while it looks, at the check when it is over", async () => {
    const f = screen(), answer = deferred<string>();
    f.native.see = () => answer.promise;
    await f.work.refresh();
    f.starts()[0].focus();
    await f.press(f.starts()[0]);
    expect(focused).toBe(f.cancel);
    answer.resolve("declined");
    await settle();
    expect(focused?.textContent).toBe(t("computer.work.check"));
  });
});

describe("the looks that follow", () => {
  it("take the next picture of that app without a click, one at a time, and show native's number", async () => {
    const f = screen(), answer = deferred<string>();
    await f.following();
    await f.tick();
    expect(f.seen()).toHaveLength(1); // nothing was asked for
    f.native.offers = [row("mail", { app: "com.example.mail" }), row("two"), row("three")];
    f.native.see = () => answer.promise;
    await f.tick();
    expect(f.seen()[1]).toMatchObject({ controlId: "ctl", step: { stepId: "two" }, follow: true });
    f.tell(3, "com.example.mail");
    expect(f.status()).not.toContain("3");
    f.tell(3);
    expect(f.status()).toBe("The agent is looking (3 of 12)");
    expect(f.listen).toHaveBeenCalledExactlyOnceWith(LOOK_EVENT, expect.any(Function));
    expect(f.cancel.hidden).toBe(false);
    await f.tick(); await f.tick();
    expect(f.seen()).toHaveLength(2);
    f.native.offers = [];
    answer.resolve("picture");
    await settle();
    f.native.offers = [row("three")];
    await f.tick();
    expect(f.seen()[2]).toMatchObject({ step: { stepId: "three" }, follow: true });
  });
  it.each([["declined", "look.declined"], ["needs", "work.needsYes"], ["stopped", "look.stopped"]])("end when native says %s", async (end, key) => {
    const f = screen();
    await f.following();
    f.native.offers = [row("two")];
    f.native.see = async () => { if (end === "declined") return end; throw end === "needs" ? "this look needs a yes on this computer first" : "stopped"; };
    await f.tick();
    expect(f.status()).toBe(t(`computer.${key}`));
    expect(f.cancel.hidden).toBe(true);
    await f.tick(); await f.tick();
    expect(f.seen()).toHaveLength(2);
    // The one that needs a yes can be started here again.
    expect(f.starts().map(b => b.disabled)).toEqual(end === "needs" ? [false] : []);
    if (end !== "needs") return;
    f.native.see = async () => "picture";
    await f.press(f.starts()[0]);
    expect(f.seen()[2]).toMatchObject({ step: { stepId: "two" }, follow: false });
  });
  it("go on after a picture that could not be taken, and say so", async () => {
    const f = screen();
    await f.following();
    f.native.offers = [row("two")];
    f.native.see = async () => "no_picture_unread";
    await f.tick();
    expect(f.status()).toBe(t("computer.look.noPicture"));
    f.native.see = async () => "picture";
    await f.tick();
    expect(f.seen()).toHaveLength(3);
  });
  it.each(["between two looks", "while the list is on its way", "while one is taken"])("Stop %s ends them", async (when) => {
    for (const by of ["button", "pane"]) {
      const f = screen(), answer = deferred<unknown>();
      await f.following();
      if (when !== "between two looks") {
        f.native.offers = when === "while one is taken" ? [row("two")] : answer.promise as never;
        f.native.see = () => answer.promise;
        await f.tick();
      }
      const before = f.seen().length;
      if (by === "button") await f.press(f.cancel); else { f.work.stop(); await settle(); }
      expect(f.stops()).toBe(1);
      expect(f.status()).toBe(t("computer.look.stopped"));
      expect(f.cancel.hidden).toBe(true);
      answer.resolve(when === "while one is taken" ? "picture" : [row("two")]);
      f.native.offers = [row("three")];
      await f.tick(); await f.tick();
      expect(f.seen()).toHaveLength(before);
      expect(f.status()).toBe(t("computer.look.stopped"));
    }
  });
  it.each(["session", "trial"])("end with the %s, but not when the pane only reads the host again", async (what) => {
    const f = screen();
    await f.following();
    const set = (on: boolean) => { if (what === "session") f.native.control = on ? "ctl" : undefined; else f.native.name = on ? "Notes" : null; };
    f.native.offers = [row("two")];
    set(false);
    await f.tick();
    set(true);
    await f.tick();
    expect(f.seen()).toHaveLength(2);
    set(false);
    await f.tick(); await f.tick();
    expect(f.status()).toBe(t("computer.look.ended"));
    set(true);
    await f.tick();
    expect(f.seen()).toHaveLength(2);
  });
  it("never go over to another session", async () => {
    const f = screen();
    await f.following();
    f.native.offers = [row("two")];
    f.native.control = "other";
    await f.tick(); await f.tick(); await f.tick();
    expect(f.seen()).toHaveLength(1);
  });
  it("end when the screen goes away, and nothing is heard any more", async () => {
    const f = screen();
    await f.following();
    f.native.offers = [row("two")];
    f.work.dispose();
    await f.tick();
    expect(f.seen()).toHaveLength(1);
    expect(f.stops()).toBe(1);
    expect(f.quiet).toHaveBeenCalledOnce();
  });
  it("leave an action its own start, wait beside it and go on after it", async () => {
    const f = screen(), action = deferred<StepResult>();
    await f.following();
    f.native.offers = [row("click", { op: "click" })];
    await f.tick();
    expect(f.calls.some(c => c[0] === "start")).toBe(false);
    expect(f.starts().map(b => b.disabled)).toEqual([false]);
    f.native.start = () => action.promise;
    await f.press(f.starts()[0]);
    f.native.offers = [row("two")];
    await f.tick(); await f.tick();
    expect(f.seen()).toHaveLength(1);
    expect(f.status()).toBe(t("computer.work.waiting"));
    action.resolve("applied");
    await settle();
    expect(f.status()).toBe(t("computer.work.done"));
    expect(f.cancel.hidden).toBe(false);
    await f.tick();
    expect(f.seen()).toHaveLength(2);
  });
  it("an action started while a picture is taken waits for its end, and Stop ends both", async () => {
    for (const stopped of [false, true]) {
      const f = screen(), answer = deferred<string>();
      await f.following();
      f.native.offers = [row("click", { op: "click" }), row("two")];
      f.native.see = () => answer.promise;
      await f.tick();
      await f.press(f.starts()[0]);
      f.tell(2);
      expect(f.status()).toBe(t("computer.work.waiting"));
      expect(f.calls.some(c => c[0] === "start")).toBe(false);
      if (stopped) await f.press(f.cancel);
      answer.resolve("picture");
      await settle();
      expect(f.calls.some(c => c[0] === "start")).toBe(!stopped);
      if (stopped) expect(f.status()).toBe(t("computer.work.stopped"));
      f.work.dispose();
    }
  });
  it("keep the keyboard at its row when the list changes, and draw nothing when it did not", async () => {
    const f = screen();
    await f.following();
    const click = row("click", { op: "click" });
    f.native.offers = [click];
    await f.tick();
    const first = f.starts()[0];
    first.focus();
    await f.tick();
    expect(f.starts()[0]).toBe(first);
    f.native.offers = [row("other", { op: "type" }), click];
    await f.tick();
    expect(focused).toBe(f.starts()[1]);
  });
});

it("an outside program starts and follows no look", async () => {
  const f = screen();
  for (const op of ["picture", "open"]) {
    f.native.offers = [row("one", { op })];
    expect(await f.work.startFor({ runId: "r-one", stepId: "one", app: NOTES }, { kind: "sdk", label: "Agent SDK" }, new AbortController().signal)).toMatchObject({ ok: false, sent: false });
  }
  f.native.offers = [row("click", { op: "click" })];
  expect(await f.work.startFor({ runId: "r-click", stepId: "click", app: NOTES }, { kind: "sdk", label: "Agent SDK" }, new AbortController().signal)).toEqual({ ok: true });
  f.native.offers = [row("two")];
  await f.tick(); await f.tick();
  expect(f.seen()).toEqual([]);
});

describe("the pane", () => {
  const all = ["computerLook", "appTrial", "computerEffect", "computerStep", "computerHandoff"];
  async function pane(on: string[], end = "picture") {
    flags(...on);
    vi.stubGlobal("addEventListener", () => undefined);
    vi.stubGlobal("removeEventListener", () => undefined);
    vi.stubGlobal("__TAURI__", { event: { listen: async () => () => undefined } });
    const calls: Array<[string, unknown?]> = [];
    const state: ComputerStatus = {
      generation: "7", supported: true, accessibility: true, screenRecording: true, apps: [{ bundleId: NOTES, name: "Notes", blocked: null }], allowApps: [NOTES],
      session: { id: "one", controlId: "one", manual: false, actions: 0, maxActions: 50, remainingSecs: 60, readGranted: false },
    };
    const made = createComputerPane({ t, gate: vi.fn(), invoke: async (cmd, ...args) => {
      calls.push([cmd, ...args]);
      if (cmd === "computer_status") return structuredClone(state);
      if (cmd === "app_trial_status") return { available: true, network: false, run: null, ended: null };
      if (cmd === "computer_executor_offers") return [row("one")];
      return cmd === "computer_executor_see" ? end : undefined;
    } });
    await made.refresh();
    await settle();
    const root = made.element as unknown as NodeStub;
    const press = async (key: string) => { root.all().find(n => n.tag === "button" && n.textContent === t(key))!.handlers.get("click")!(); await settle(); };
    await press("computer.work.check");
    return { made, root, press, calls, of: (cmd: string) => calls.filter(c => c[0] === cmd) };
  }
  it.each(["computerLook", "appTrial"])("asks for no looks without %s", async (off) => {
    const p = await pane(all.filter(f => f !== off));
    expect(looksOn()).toBe(false);
    expect(p.of("computer_executor_offers")).toEqual([["computer_executor_offers"]]);
    expect(words(p.root)).toContain(t("computer.work.unsupported"));
    p.made.dispose();
  });
  it("starts one under its session, and its Stop ends what follows", async () => {
    const p = await pane(all);
    expect(p.of("computer_executor_offers")).toEqual([["computer_executor_offers", { looks: true }]]);
    await p.press("computer.work.start");
    expect(p.of("computer_executor_see")).toMatchObject([[expect.anything(), { controlId: "one", follow: false }]]);
    void p.made.stop();
    await vi.advanceTimersByTimeAsync(3 * FOLLOW_MS);
    expect(p.of("computer_executor_see")).toHaveLength(1);
    expect(p.of("computer_executor_stop").length).toBeGreaterThan(0);
    p.made.dispose();
  });
  it("reads the trial and the allowed apps again when an app was opened", async () => {
    const p = await pane(all, "opened");
    const before = [p.of("app_trial_status").length, p.of("computer_status").length];
    await p.press("computer.work.start");
    expect([p.of("app_trial_status").length, p.of("computer_status").length]).toEqual(before.map(n => n + 1));
    p.made.dispose();
  });
});

describe("the pictures of a run's report", () => {
  const kept = (n: number, attempt = "2026-12-24T10:00:00Z") => ({ id: `p${n}-${attempt}`, number: n, attempt });
  async function report(pictures: unknown = [kept(1), kept(3)]) {
    const native = { pictures, png: async () => png as unknown, gone: async () => true as unknown };
    const png = Buffer.from(randomUUID()).toString("base64");
    const invoke = vi.fn(async (cmd: string, _args?: Record<string, unknown>) => (cmd === "computer_look_pictures" ? native.pictures : cmd === "computer_look_picture" ? native.png() : native.gone()));
    const made = createLookReport({ t, invoke, runId: "run" });
    await made.refresh();
    const root = made.element as unknown as NodeStub;
    const button = (text: string) => root.all().find(n => n.tag === "button" && n.textContent === text)!;
    const press = async (text: string) => { button(text).handlers.get("click")!(); await settle(); };
    const image = () => root.all().find(n => n.tag === "img");
    return { native, png, invoke, made, root, button, press, image };
  }
  it.each([[[]], ["nonsense"]])("shows nothing for %j", async (list) => {
    expect((await report(list)).root.hidden).toBe(true);
  });
  it("loads a picture only on its click, one at a time, and says where they are", async () => {
    const r = await report();
    expect(r.root.hidden).toBe(false);
    expect(words(r.root)).toContain(t("computer.look.reportNote"));
    expect(r.invoke.mock.calls).toEqual([["computer_look_pictures", { runId: "run" }]]);
    await r.press("Picture 3");
    expect(r.invoke).toHaveBeenLastCalledWith("computer_look_picture", { runId: "run", id: kept(3).id });
    expect(r.image()).toMatchObject({ src: `data:image/png;base64,${r.png}`, alt: t("computer.look.alt", { n: "3" }) });
    const first = r.image()!;
    await r.press("Picture 1");
    expect(first.src).toBeUndefined();
    expect(r.root.all().filter(n => n.tag === "img")).toHaveLength(1);
    r.native.png = async () => null;
    await r.press("Picture 3");
    expect(r.image()).toBeUndefined();
    expect(words(r.root)).toContain(t("computer.look.gone"));
  });
  it("tells two pictures with one number apart", async () => {
    const r = await report([kept(1), kept(1, "2026-12-24T11:30:00Z"), kept(2)]);
    const names = r.root.all().filter(n => n.tag === "button").map(n => n.textContent);
    expect(new Set(names).size).toBe(4);
    expect(names[2]).toBe("Picture 2");
  });
  it("deletes them, and says so when something is still there", async () => {
    const r = await report();
    await r.press("Picture 1");
    r.native.gone = async () => { r.native.pictures = [kept(3)]; return false; };
    r.button(t("computer.look.delete")).focus();
    await r.press(t("computer.look.delete"));
    expect(r.image()).toBeUndefined();
    expect(words(r.root)).toContain(t("computer.look.deleteFailed"));
    expect(r.button("Picture 1")).toBeUndefined();
    expect(r.button("Picture 3")).toBeDefined();
    r.native.gone = async () => { r.native.pictures = []; return true; };
    await r.press(t("computer.look.delete"));
    expect(r.invoke).toHaveBeenCalledWith("computer_look_delete", { runId: "run" });
    expect(words(r.root)).toContain(t("computer.look.deleted"));
    expect(r.button(t("computer.look.delete")).hidden).toBe(true);
    expect(focused?.textContent).toBe(t("computer.look.reportTitle"));
  });
  it("forgets the picture when it goes away, also one that comes late", async () => {
    const r = await report();
    await r.press("Picture 1");
    const img = r.image()!;
    r.made.dispose();
    expect(img.src).toBeUndefined();
    expect(r.image()).toBeUndefined();
    const l = await report(), late = deferred<unknown>();
    l.native.png = () => late.promise;
    await l.press("Picture 1");
    l.made.dispose();
    late.resolve(l.png);
    await settle();
    expect(l.image()).toBeUndefined();
  });
  it.each([true, false])("is under the run that is opened, with the flag only (%s)", async (on) => {
    flags(...(on ? ["computerLook", "appTrial", "computerEffect"] : ["appTrial", "computerEffect"]));
    const invoke = vi.fn(async (cmd: string) => (cmd === "computer_look_pictures" ? [kept(1)] : "AAAA"));
    vi.stubGlobal("__TAURI__", { core: { invoke } });
    vi.stubGlobal("fetch", async () => Response.json({ messages: [] }));
    const host = new NodeStub("div");
    const chat = chatPanel(host as unknown as HTMLElement, { apiUrl: "http://127.0.0.1:18183/api/v1", token: randomUUID(), refreshToken: randomUUID() } as Config);
    const open = chat.trigger("job") as unknown as NodeStub;
    expect(invoke).not.toHaveBeenCalled();
    open.handlers.get("click")!();
    await settle();
    expect(invoke.mock.calls.filter(([cmd]) => cmd !== "api_request")).toEqual(on ?[["computer_look_pictures", { runId: "job" }]] : []);
    expect(words(host).includes(t("computer.look.reportTitle"))).toBe(on);
    if (on) {
      host.all().find(n => n.textContent === "Picture 1")!.handlers.get("click")!();
      await settle();
      const img = host.all().find(n => n.tag === "img")!;
      expect(img.src).toBeDefined();
      chat.close();
      expect(img.src).toBeUndefined();
    }
    chat.close();
    expect(host.children).toEqual([]);
  });
});

it.each([...LOCALES])("has its words in %s", locale => {
  const l = makeT(locale);
  const keys = Object.keys(MESSAGES.en).filter(k => k.startsWith("computer.look.") || ["computer.work.picture", "computer.work.open", "computer.work.needsYes", "computer.work.notTaken"].includes(k));
  expect(keys).toHaveLength(37);
  for (const key of keys) {
    expect(l(key, { app: "Notes", used: "3", of: "12", n: "4" }), key).not.toMatch(/computer\.\w|\{/);
    if (locale !== "en") expect(l(key), key).not.toBe(t(key));
  }
});
