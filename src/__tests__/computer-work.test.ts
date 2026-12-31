import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Refusal } from "../computer-dispatch";
import { renderStepReview } from "../computer-step-review";
import { waitingSteps } from "../computer-steps";
import { createWorkScreen, type StepProgress, type StepResult } from "../computer-work";
import { LOCALES, makeT } from "../i18n";

class NodeStub {
  children: NodeStub[] = [];
  handlers = new Map<string, () => void>();
  disabled = false; hidden = false; className = ""; textContent = ""; type = "";
  constructor(readonly tag: string) {}
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: NodeStub[]) { this.children = nodes; }
  contains(node: NodeStub) { return this.all().includes(node); }
  setAttribute() {}
  focus() {}
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
beforeEach(() => { vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) }); });
afterEach(() => { vi.unstubAllGlobals(); });

const t = makeT("en");
const offer = { runId: "r", stepId: "s", task: "Send the note", step: "Type it", app: "com.example.notes", op: "type" };
type Start = (progress: StepProgress, signal: AbortSignal) => StepResult | Promise<StepResult>;
function screen(opts: { offers?: () => unknown; start?: Start; forget?: () => unknown; name?: (id: string) => string | null; here?: () => Promise<void>; forgotten?: () => void; inFront?: () => void } = {}) {
  const invoke = vi.fn(async (cmd: string, _args?: Record<string, unknown>) => (cmd === "computer_executor_offers" ? (opts.offers ?? (() => [offer]))() : opts.forget?.()));
  const start = vi.fn(async (_app: string, _step: object, signal: AbortSignal, progress: StepProgress) => (opts.start ?? (() => "applied" as const))(progress, signal));
  const askHere = vi.fn(opts.here ?? (async () => undefined));
  const work = createWorkScreen({ outside: true, askHere, t, invoke, forgotten: opts.forgotten, inFront: opts.inFront, now: () => 7, start, appName: opts.name ?? (() => "Notes") });
  const root = work.element as unknown as NodeStub;
  const status = root.children[3];
  const button = (key: string) => root.all().find(n => n.tag === "button" && n.textContent === t(`computer.work.${key}`))!;
  const press = (key: string) => button(key).handlers.get("click")!();
  const says = (key: string, vars?: Record<string, string>) => vi.waitFor(() => expect(status.textContent).toBe(t(`computer.work.${key}`, vars)));
  const listed = async () => { await work.refresh(); expect(button("start")).toBeDefined(); };
  return { work, invoke, start, askHere, root, status, button, press, says, listed };
}

// BIL-07
describe("a step that does not work in the background", () => {
  const refuse: Start = p => { p.refused?.("notBehind"); return "denied"; };
  it("is offered in front only while it could start, and nothing is changed for one that cannot", async () => {
    let name: string | null = "Notes";
    const inFront = vi.fn();
    const f = screen({ start: refuse, name: () => name, inFront });
    await f.listed();
    f.press("start");
    await f.says("notBehind");
    expect([f.button("inFront").hidden, f.button("inFront").disabled]).toEqual([false, false]);
    name = null; // the session ended, or the app is not allowed any more
    f.work.update();
    expect(f.button("inFront").disabled).toBe(true);
    f.press("inFront");
    expect([inFront.mock.calls.length, f.start.mock.calls.length]).toEqual([0, 1]);
    name = "Notes";
    f.work.update();
    expect(f.button("inFront").disabled).toBe(false);
    f.press("inFront"); f.press("inFront");
    expect([inFront.mock.calls.length, f.start.mock.calls.length]).toEqual([1, 2]);
    await vi.waitFor(() => expect(f.button("inFront").hidden).toBe(false));
    await f.work.refresh(); // a new list: the offer belonged to the old one
    expect(f.button("inFront").hidden).toBe(true);
  });
  it.each(["refused", "stopped"] as const)("another refusal (%s) offers nothing", async (why) => {
    const f = screen({ start: p => { p.refused?.(why === "stopped" ? "notBehind" : why); if (why === "stopped") f.press("cancel"); return "denied"; }, inFront: vi.fn() });
    await f.listed();
    f.press("start");
    await f.says(why);
    expect(f.button("inFront").hidden).toBe(true);
  });
});

describe("the list of waiting steps", () => {
  it("reads only whole rows, and names an app only for an action it knows", () => {
    expect(waitingSteps([offer, null, { ...offer, runId: 1 }, { ...offer, task: undefined }, { ...offer, op: "shell" }, { ...offer, app: null }])).toEqual([
      offer, { ...offer, op: null, app: null }, { ...offer, app: null },
    ]);
    expect(() => waitingSteps({ offers: [] })).toThrow();
  });
  it("asks nothing by itself and says when nothing waits", async () => {
    const f = screen({ offers: () => [] });
    expect(f.invoke).not.toHaveBeenCalled();
    f.press("check");
    await f.says("none");
  });
  it.each([["no platform dispatch key is pinned in this build", "off"], ["computer execution is not available on this server", "off"], ["the server did not answer", "unreachable"]])("says why there is no list (%s), and keeps no old one", async (error, key) => {
    let fail = false;
    const f = screen({ offers: () => { if (fail) throw error; return [offer]; } });
    await f.listed();
    fail = true;
    await f.work.refresh();
    await f.says(key);
    expect(f.button("start")).toBeUndefined();
  });
  it("shows what will be done and does not start in an app that is not allowed now", async () => {
    let name: string | null = null;
    const f = screen({ name: () => name });
    await f.listed();
    expect(f.button("start").disabled).toBe(true);
    f.press("start");
    expect(f.start).not.toHaveBeenCalled();
    expect(f.root.all().some(n => n.textContent.includes(t("computer.work.allow")))).toBe(true);
    name = "Notes";
    f.work.update();
    expect(f.button("start").disabled).toBe(false);
    expect(f.root.all().map(n => n.textContent)).toEqual(expect.arrayContaining(["Send the note", "Type it", "Type a text in Notes."]));
  });
  it("never starts a step this version cannot carry out", async () => {
    const f = screen({ offers: () => [{ ...offer, op: null, app: null }] });
    await f.listed();
    expect(f.button("start").disabled).toBe(true);
    f.press("start");
    expect(f.start).not.toHaveBeenCalled();
  });
});

describe("how a step ends", () => {
  it.each<[string, Start, string]>([
    ["applied and seen", () => "applied", "done"],
    ["applied, and nobody looked what the app made of it", () => "sent", "sent"],
    ["not approved in time", () => "stalled", "expired"],
    ["an answer nobody can read", () => "unconfirmed", "unknown"],
    ["an error", () => { throw Error("x"); }, "unknown"],
    ["an attempt that sent nothing", (p) => { p.nothingSent?.("refused"); return "unconfirmed"; }, "refused"],
    ["a failed turn", () => "failed", "unknown"],
    ...(["unknown", "phone", "off", "expired", "stopped", "gone", "unreachable", "busy", "refused"] as Refusal[]).map((why): [string, Start, string] => [`refused: ${why}`, (p) => { p.refused?.(why); return "denied"; }, why]),
  ])("%s", async (_name, start, key) => {
    const f = screen({ start });
    await f.listed();
    f.press("start");
    await f.says(key, { app: "Notes" });
    expect(f.button("start")).toBeUndefined(); // never the same offer twice
    expect(f.button("cancel").hidden).toBe(true);
  });
  it("asks for the code from the e-mail when the server wants one, and takes it back with the next step", async () => {
    let wants = true;
    const f = screen({ start: (p) => { if (!wants) return "applied"; p.refused?.("code"); return "denied"; } });
    const entry = f.root.all().find(n => n.className === "enroll-code-entry")!;
    expect(entry.hidden).toBe(true);
    await f.listed();
    f.press("start");
    await f.says("code");
    expect(entry.hidden).toBe(false);
    wants = false;
    await f.listed();
    f.press("start");
    await f.says("done");
    expect(entry.hidden).toBe(true);
  });
  it("can be stopped only while it waits, and one step runs at a time", async () => {
    let progress!: StepProgress;
    let end!: (r: StepResult) => void;
    const f = screen({ offers: () => [offer, { ...offer, stepId: "s2" }], start: (p) => { progress = p; return new Promise(r => { end = r; }); } });
    await f.listed();
    const second = f.root.all().filter(n => n.textContent === t("computer.work.start"))[1];
    f.press("start");
    await f.says("waiting");
    expect(f.button("cancel").hidden).toBe(false);
    second.handlers.get("click")!();
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.button("start").disabled && f.button("forget").disabled && f.button("check").disabled).toBe(true);
    progress.released!();
    await f.says("running");
    expect(f.button("cancel").hidden).toBe(true);
    end("applied");
    await f.says("done");
  });
  it("Stop waiting aborts the wait and says that nothing was done", async () => {
    const f = screen({ start: (_p, signal) => new Promise(r => signal.addEventListener("abort", () => r("denied"))) });
    await f.listed();
    f.press("start");
    f.press("cancel");
    await f.says("stopped");
  });
  it("hands over the step as it was shown, for native to compare", async () => {
    const f = screen();
    await f.listed();
    f.press("start");
    await f.says("done");
    expect(f.start.mock.calls[0].slice(0, 2)).toEqual([offer.app, { runId: "r", stepId: "s", app: offer.app, op: "type", step: "Type it" }]);
  });
  it("an earlier attempt stays unknown even when the wait was stopped", async () => {
    const f = screen({ start: (p, signal) => new Promise(r => signal.addEventListener("abort", () => { p.refused?.("unknown"); r("denied"); })) });
    await f.listed();
    f.press("start");
    f.press("cancel");
    await f.says("unknown", { app: "Notes" });
  });
  it("shows a click an agent asked for like any click, and says which point the phone is asked about", async () => {
    let end!: (r: StepResult) => void;
    let progress!: StepProgress;
    const f = screen({ offers: () => [{ ...offer, op: "look" }], start: (p) => { progress = p; return new Promise(r => { end = r; }); } });
    await f.listed();
    expect(f.root.all().map(n => n.textContent)).toContain(t("computer.work.click", { app: "Notes" }));
    f.press("start");
    await f.says("waiting");
    expect(f.start.mock.calls[0][1]).toMatchObject({ op: "look" });
    progress.point!({ app: offer.app, x: 3, y: 4 });
    const asked = t("computer.work.point", { app: "Notes", x: "3", y: "4" });
    await vi.waitFor(() => expect(f.status.textContent).toBe(`${asked} ${t("computer.work.pictureWaiting")}`));
    progress.picture!();
    expect(f.status.textContent).toBe(`${asked} ${t("computer.work.pictureShown")}`);
    end("applied");
    await f.says("done");
    progress.point!({ app: offer.app, x: 5, y: 6 }); // late
    await f.says("done");
  });
  it("aborts the wait when it goes away, and writes nothing afterwards", async () => {
    let gone = false;
    const f = screen({ start: (_p, signal) => new Promise(r => signal.addEventListener("abort", () => { gone = true; r("denied"); })) });
    await f.listed();
    f.press("start");
    await f.says("waiting");
    f.work.dispose();
    await vi.waitFor(() => expect(gone).toBe(true));
    await f.says("waiting");
    await f.work.refresh();
    expect(f.invoke).toHaveBeenCalledOnce();
  });
});

describe("what is read before a text, keys or a scroll", () => {
  const review = { kind: "computer.input.v1" as const, app: offer.app, op: "type" as const, value: "Milk \n\u202eBread", x: null, y: null,
    target: { appName: "Notes", windowId: 3, windowTitle: "Shopping\u200b list", field: { role: "text area", label: "Note" } } };
  type Drawn = NodeStub & { dir?: string };
  const words = (node: NodeStub): string => node.textContent + node.children.map(words).join("");
  const draw = (over: object = {}, locale: Parameters<typeof makeT>[0] = "en") => renderStepReview(makeT(locale), { ...review, ...over }) as unknown as NodeStub;

  it("shows the whole text with its invisible characters, and where it goes", () => {
    const root = draw({ value: `${"word ".repeat(1600)}end\u00a0` });
    expect(words(root)).toContain(`${"word ".repeat(1600)}end[U+00A0]`);
    const marks = draw().all().filter(n => n.className === "cc-mark") as Drawn[];
    expect(marks.map(n => n.textContent)).toEqual(["␣", "↵", "[U+202E]", "[U+200B]", "␣"]);
    expect(marks.every(n => n.tag === "bdi" && n.dir === "ltr")).toBe(true);
    for (const part of ["Notes", "Shopping", "Note", "text area", t("computer.work.reviewMarks"), t("computer.work.reviewUpdate")]) expect(words(draw())).toContain(part);
    expect(words(draw({ value: "plain", target: { ...review.target, windowTitle: "List" } }))).not.toContain(t("computer.work.reviewMarks"));
  });
  it("shows a text whose letters run both ways a second time, in the order it is typed", () => {
    const both = draw({ value: "100\u05d0200" });
    const again = (both.all() as Drawn[]).filter(n => n.className.includes("cc-order"));
    expect(again.map(n => [words(n), n.dir])).toEqual([["100\u05d0200", "ltr"]]);
    expect(words(both)).toContain(t("computer.work.reviewOrder"));
    expect(words(draw())).not.toContain(t("computer.work.reviewOrder"));
    expect(words(draw())).toContain(offer.app); // two apps can have one name
  });
  it("says that a step runs in the background, and only then", () => {
    expect(words(draw({ target: { ...review.target, background: true } }))).toContain(t("computer.work.reviewBehind"));
    expect(words(draw())).not.toContain(t("computer.work.reviewBehind"));
  });
  it("says why an approved step was not done when the window changed", async () => {
    const f = screen({ start: (p) => { p.nothingSent?.("moved"); return "unconfirmed"; } });
    await f.listed();
    f.press("start");
    await f.says("moved");
  });
  // A turn that ends here does not wait for native, whose answer comes a moment later.
  it("takes back that nobody knows when native then says that it sent nothing, but not over anything newer", async () => {
    let late: StepProgress["nothingSent"];
    const f = screen({ start: (p) => { late = p.nothingSent; return "unconfirmed"; } });
    await f.listed();
    f.press("start");
    await f.says("unknown", { app: "Notes" });
    late!("stopped");
    expect(f.status.textContent).toBe(t("computer.work.stopped"));
    late!("moved");
    expect(f.status.textContent).toBe(t("computer.work.stopped"));
    await f.listed();
    f.press("start");
    await f.says("unknown", { app: "Notes" });
    await f.listed(); // a new list
    late!("stopped");
    expect(f.status.textContent).toBe("");
    // The next step ends in the very same words: they are about that one.
    const first = late!;
    f.press("start");
    await f.says("unknown", { app: "Notes" });
    first("stopped");
    expect(f.status.textContent).toBe(t("computer.work.unknown", { app: "Notes" }));
  });
  it("lets a text choose its own direction, and reads keys left to right", () => {
    const box = (over: object) => (draw(over).all() as Drawn[]).find(n => n.className === "cc-exact mono")!.dir;
    expect([box({}), box({ op: "key", value: "cmd+s" })]).toEqual(["auto", "ltr"]);
  });
  it("says a scroll in words, and says so when a window or field has no name", () => {
    const scroll = words(draw({ op: "scroll", value: "0,300", x: 4, y: 5, target: { appName: "", windowId: 3, windowTitle: "", field: null } }));
    for (const part of ["Down 300 px", "4, 5", offer.app, t("computer.work.reviewNoTitle")]) expect(scroll).toContain(part);
    expect(words(draw({ op: "key", value: "tab", target: { ...review.target, field: null } }))).toContain(t("computer.work.reviewNoField"));
  });
  it.each([...LOCALES])("has all its words in %s", locale => {
    const l = makeT(locale);
    for (const over of [{}, { target: { ...review.target, background: true } }, { op: "key", value: "tab", target: { ...review.target, windowTitle: "", field: null } }, { op: "scroll", value: "-7,-8", x: 1, y: 2, target: { ...review.target, field: null } }]) {
      expect(words(draw(over, locale))).not.toContain("computer.work.");
    }
    for (const key of ["noPicture", "noWindow", "noField", "password", "tooLong", "unshown", "moved", "keyboard", "inputMethod", "phonePicture", "changed", "noPermission", "locked", "layout", "notFront", "notBehind", "inFront", "tookFocus", "noLine", "pictureWaiting", "pictureShown"]) expect(l(`computer.work.${key}`, { app: "X" })).not.toMatch(/computer\.work|\{app\}/);
    const point = l("computer.work.point", { app: "Notes", x: "31", y: "42" });
    expect(point).not.toMatch(/computer\.work|\{/);
    for (const part of ["Notes", "31", "42"]) expect(point).toContain(part);
  });
  it("is on the screen while the step waits, and gone when it ends", async () => {
    let end!: (r: StepResult) => void;
    let show!: NonNullable<StepProgress["show"]>;
    const f = screen({ start: (p) => { show = p.show!; return new Promise(r => { end = r; }); } });
    await f.listed();
    f.press("start");
    await f.says("waiting");
    show(review);
    expect(words(f.root)).toContain("Bread");
    end("applied");
    await f.says("done");
    expect(words(f.root)).not.toContain("Bread");
    expect(() => show(review)).toThrow(); // late: nobody waits for it any more
    expect(words(f.root)).not.toContain("Bread");
  });
  it.each(["noWindow", "noField", "password", "tooLong", "unshown", "keyboard", "inputMethod", "phonePicture", "changed", "noPermission", "locked", "layout", "notFront", "notBehind", "tookFocus", "noLine"] as const)("says why a step that could not be read was not done: %s", async (why) => {
    const f = screen({ start: (p) => { p.refused?.(why); return "denied"; } });
    await f.listed();
    f.press("start");
    await f.says(why, { app: "Notes" });
  });
});

describe("forget this Mac", () => {
  it.each<[string, () => unknown, string]>([
    ["removed", () => "removed", "forgotten"],
    ["nothing", () => "nothing", "noKey"],
    ["unconfirmed", () => "unconfirmed", "forgetLater"],
    ["a refusal while a step runs", () => { throw "another step is in progress on this computer"; }, "busy"],
    ["no pinned key", () => { throw "no platform dispatch key is pinned in this build"; }, "off"],
    ["an error", () => { throw "keychain"; }, "forgetFailed"],
    ["an answer it does not know", () => "yes", "forgetFailed"],
  ])("%s", async (_name, forget, key) => {
    const forgotten = vi.fn();
    const f = screen({ forget, forgotten });
    f.press("forget");
    await f.says(key);
    expect(forgotten).toHaveBeenCalledTimes(["forgotten", "noKey", "forgetLater"].includes(key) ? 1 : 0);
    expect(f.invoke.mock.calls).toEqual([["computer_executor_forget", { ts: 7 }]]);
  });
  it("says nothing when the user declined", async () => {
    const f = screen({ forget: () => null });
    f.press("forget");
    await vi.waitFor(() => expect(f.button("forget").disabled).toBe(false));
    expect(f.status.textContent).toBe("");
  });
});

describe("a step an outside program names (BIL-11)", () => {
  const source = { kind: "sdk", label: "Agent SDK" } as const;
  const named = { runId: "r", stepId: "s", app: offer.app };
  const signal = () => new AbortController().signal;
  it("starts the step the server offers, says who asked, and passes the source on", async () => {
    let said = "";
    const f = screen({ start: () => { said = f.root.all().map(n => n.textContent).join("\n"); return "applied"; } });
    expect(await f.work.startFor(named, source, signal())).toEqual({ ok: true });
    expect(said).toContain(t("computer.outside.step", { name: "Agent SDK" }));
    expect(f.root.all().map(n => n.textContent).join("\n")).not.toContain("Agent SDK");
    expect(f.start.mock.calls[0]?.[1]).toEqual({ runId: "r", stepId: "s", app: offer.app, op: "type", step: "Type it", externalSource: source });
  });
  it("asks on this Mac first, with the source, and never for a step the user starts here", async () => {
    let yes = () => {};
    const f = screen({ here: () => new Promise<void>(r => { yes = r; }) });
    const run = f.work.startFor(named, source, signal());
    await vi.waitFor(() => expect(f.askHere).toHaveBeenCalledWith({ runId: "r", stepId: "s", app: offer.app, op: "type", step: "Type it" }, source, expect.any(AbortSignal)));
    expect(f.start).not.toHaveBeenCalled();
    yes();
    expect(await run).toEqual({ ok: true });
    const own = screen({ here: async () => { throw new Error("never asked"); } });
    await own.listed();
    own.press("start");
    await own.says("done");
    expect(own.askHere).not.toHaveBeenCalled();
  });
  it("sends nothing to the phone after a no here, a Stop, or a hang-up while it was asked", async () => {
    for (const [reason, says] of [["the user said no on this computer", "refused"], ["stopped", "stopped"]] as const) {
      const f = screen({ here: async () => { throw reason; } });
      expect(await f.work.startFor(named, source, signal())).toMatchObject({ ok: false, sent: false });
      expect(f.start).not.toHaveBeenCalled();
      await f.says(says);
    }
    const gone = new AbortController();
    const f = screen({ here: async () => { gone.abort(); } });
    expect(await f.work.startFor(named, source, gone.signal)).toMatchObject({ ok: false, sent: false });
    expect(f.start).not.toHaveBeenCalled();
  });
  it("starts nothing the server does not offer for this app, or that is not allowed now", async () => {
    const f = screen();
    for (const other of [{ ...named, stepId: "x" }, { ...named, app: "com.example.mail" }, { ...named, runId: "x" }]) {
      expect(await f.work.startFor(other, source, signal())).toMatchObject({ ok: false, sent: false });
    }
    expect(await screen({ name: () => null }).work.startFor(named, source, signal())).toMatchObject({ ok: false, sent: false });
    const gone = new AbortController();
    gone.abort();
    expect(await f.work.startFor(named, source, gone.signal)).toMatchObject({ ok: false, sent: false });
    expect(f.start).not.toHaveBeenCalled();
  });
  it("says whether something may have been sent", async () => {
    const end = async (start: Start) => screen({ start }).work.startFor(named, source, signal());
    expect(await end(() => "stalled")).toMatchObject({ sent: false });
    expect(await end(p => { p.refused?.("phone"); return "denied"; })).toMatchObject({ sent: false });
    expect(await end(p => { p.nothingSent?.("moved"); return "unconfirmed"; })).toMatchObject({ sent: false });
    expect(await end(p => { p.refused?.("unknown"); return "denied"; })).toMatchObject({ sent: true });
    expect(await end(() => "unconfirmed")).toMatchObject({ sent: true });
    expect(await end(() => "failed")).toMatchObject({ sent: true });
    expect(await end(() => { throw Error("x"); })).toMatchObject({ sent: true });
  });
  it("ends the wait when the program hangs up, and waits for no second step", async () => {
    const gone = new AbortController();
    const f = screen({ start: (_p, stop) => new Promise(r => stop.addEventListener("abort", () => r("denied"))) });
    const first = f.work.startFor(named, source, gone.signal);
    await f.says("waiting");
    expect(await f.work.startFor(named, source, signal())).toMatchObject({ ok: false, sent: false });
    gone.abort();
    expect(await first).toMatchObject({ ok: false, sent: false });
  });
});
