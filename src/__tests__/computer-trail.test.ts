import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createComputerPane, type ComputerStatus } from "../computer-pane";
import { createTrail, stepText, TRAIL_EVENT, type TrailStep } from "../computer-trail";
import { LOCALES, makeT, MESSAGES } from "../i18n";

let focused: NodeStub | undefined;
class NodeStub {
  children: NodeStub[] = [];
  handlers = new Map<string, () => void>();
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  disabled = false; hidden = false; checked = false; className = ""; textContent = ""; type = ""; value = ""; alt = ""; tabIndex = -1; src?: string; scrollTop = 0;
  constructor(readonly tag: string) {}
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  after() { /* not needed here */ }
  replaceChildren(...nodes: NodeStub[]) { this.children = nodes; this.scrollTop = 0; }
  contains(node: NodeStub) { return this.all().includes(node); }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  removeAttribute(name: string) { if (name === "src") delete this.src; }
  focus() { focused = this; }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
beforeEach(() => {
  focused = undefined;
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag), get activeElement() { return focused; } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const t = makeT("en");
const NOTES = "com.example.notes";
const settle = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };
const step = (id: number, op: string, over: Partial<TrailStep> = {}): TrailStep => ({ id, at: 1_700_000_000_000 + id * 1000, op, app: NOTES, by: { kind: "pane" }, background: false, end: "done", gone: false, ...over });
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

/** Fake native: it holds the steps and the pictures, and says when something changed. */
async function trail(steps: TrailStep[] = [], live = true) {
  const native = { pictures: false, steps, png: { 1: "UE5H" } as Record<number, unknown>, fails: "" };
  const calls: Array<[string, unknown?]> = [];
  let instead: (cmd: string, args?: Record<string, unknown>) => unknown = () => undefined;
  let tell: () => void = () => undefined;
  const quiet = vi.fn();
  const made = createTrail({
    t, appName: id => (id === NOTES ? "Notes" : id),
    listen: async (event, on) => { expect(event).toBe(TRAIL_EVENT); tell = () => on({ payload: null }); return quiet; },
    invoke: async (cmd, args) => {
      calls.push([cmd, args]);
      const other = instead(cmd, args);
      if (other !== undefined) return other;
      if (native.fails === cmd) throw new Error("no");
      if (cmd === "computer_trail_picture") return native.png[(args as { id: number }).id] ?? null;
      if (cmd === "computer_trail_delete") { native.steps = []; native.pictures = false; return undefined; }
      if (typeof args?.pictures === "boolean") native.pictures = args.pictures;
      return { pictures: native.pictures, steps: native.steps };
    },
  });
  made.update(live);
  await settle();
  const root = made.element as unknown as NodeStub;
  const find = (label: string) => root.all().filter(n => n.tag === "button" && !n.hidden && n.textContent === label);
  const press = async (b: NodeStub) => { b.focus(); b.handlers.get("click")!(); await settle(); };
  const box = root.all().find(n => n.type === "checkbox")!;
  const tick = async (on: boolean) => { box.checked = on; box.handlers.get("change")!(); await settle(); };
  const rows = () => root.all().filter(n => n.tag === "li").map(n => n.all().filter(c => c.tag === "div" && c.textContent).map(c => c.textContent).join(" | "));
  const status = () => root.all().find(n => n.attrs.role === "status")!.textContent;
  const image = () => root.all().find(n => n.tag === "img");
  return { native, calls, made, root, find, press, box, tick, rows, status, image, quiet, answer: (by: typeof instead) => { instead = by; }, tell: async () => { tell(); await settle(); } };
}

describe("the steps", () => {
  it("shows what native did, in its order, with who asked and how it ended", async () => {
    const f = await trail([
      step(1, "screenshot"),
      step(2, "click", { point: [50, 25], end: "sent", by: { kind: "run" } }),
      step(3, "type", { chars: 7, end: "unknown", by: { kind: "program", name: "Tool" }, background: true }),
      step(4, "key", { keys: "cmd+s", end: "notDone" }), step(5, "key"), step(6, "scroll", { end: "running" }),
      step(7, "look", { by: { kind: "run" } }), step(8, "taken", { app: undefined, by: undefined }), step(9, "stopped", { app: undefined, by: undefined }),
      step(10, "ended", { app: undefined, by: undefined }),
    ]);
    const lines = f.rows().map(r => r.replace(/^.*? · /, ""));
    expect(f.root.all().filter(n => n.className === "cc-missing").map(n => n.textContent)).toEqual([t("computer.trail.unknown")]);
    expect(lines).toEqual([
      "Picture of Notes | Done",
      "Click at 50, 25 in Notes | Sent. Whether it had any effect was not checked. | For a task",
      "Text in Notes (length: 7) | Not known whether it happened | In the background · Asked by Tool",
      "Keys in Notes: cmd+s | Not done", "One key in Notes | Done", "Scroll in Notes | In progress",
      "An agent’s look at Notes | Done | For a task | This list never holds what an agent saw. Look for it in the report of its run.", "You took control", "Session stopped", "Session ended at its time or action limit",
    ]);
    const list = f.root.all().find(n => n.tag === "ol")!;
    expect([list.tabIndex, list.attrs["aria-label"]]).toEqual([0, t("computer.trail.title")]); // scrolls by keyboard
    list.scrollTop = 40;
    f.native.steps = [...f.native.steps.slice(0, 5), step(6, "scroll", { end: "sent" })];
    await f.tell();
    expect([f.rows().length, list.scrollTop]).toEqual([6, 40]);
    expect(f.rows()[5]).toContain("Whether it had any effect was not checked");
  });
  it("says so when there is none, and shows nothing old when native cannot be read", async () => {
    const f = await trail();
    expect(f.status()).toBe(t("computer.trail.empty"));
    expect(f.find(t("computer.trail.delete"))).toHaveLength(0);
    f.native.steps = [step(1, "screenshot", { picture: 1 })];
    await f.tell();
    expect(f.status()).toBe("");
    await f.press(f.find(t("computer.trail.show"))[0]);
    const image = f.image()!;
    f.native.fails = "computer_trail";
    await f.tell();
    expect([f.rows(), f.status(), f.image(), image.src]).toEqual([[], t("computer.trail.failed"), undefined, undefined]);
    f.native.fails = "";
    await f.tell();
    expect(f.rows()).toHaveLength(1);
    const row = () => f.root.all().find(n => n.tag === "li");
    const drawn = row();
    await f.tell();
    expect(row()).toBe(drawn); // nothing changed, so nothing is drawn anew under a screen reader
  });
  it("listens before it reads, and until then offers nothing", async () => {
    const listening = deferred<() => void>(), calls: string[] = [];
    const made = createTrail({ t, appName: id => id, listen: () => listening.promise, invoke: async cmd => { calls.push(cmd); return { pictures: false, steps: [step(1, "scroll")] }; } });
    const all = () => (made.element as unknown as NodeStub).all();
    const remove = all().find(n => n.textContent === t("computer.trail.delete"))!;
    expect([all().find(n => n.type === "checkbox")!.disabled, remove.hidden]).toEqual([true, true]);
    await settle();
    expect(calls).toEqual([]);
    listening.resolve(() => undefined);
    await settle();
    expect([calls, remove.hidden]).toEqual([["computer_trail"], false]);
  });
  it("names a step this page does not know as native names it", () => {
    expect(stepText(t, step(1, "drag"), () => "Notes")).toBe("drag · Notes");
  });
  it("has a sentence for every kind of step in every language", () => {
    for (const locale of LOCALES) {
      const words = makeT(locale);
      for (const op of ["screenshot", "click", "double_click", "right_click", "type", "key", "scroll", "look", "open", "taken", "returned", "stopped", "ended"]) {
        const text = stepText(words, step(1, op, { point: [3, 4], chars: 5, keys: "cmd+s" }), () => "Notes");
        expect(text, `${locale} ${op}`).not.toMatch(/computer\.|review\.|[{}?]/);
      }
      if (locale !== "en") for (const key of Object.keys(MESSAGES.en).filter(k => k.startsWith("computer.trail."))) expect(MESSAGES[locale][key], `${locale} ${key}`).not.toBe(MESSAGES.en[key]);
    }
  });
});

describe("the pictures", () => {
  const seen = () => [step(1, "screenshot", { picture: 1, size: [200, 100] }), step(2, "click", { point: [50, 25], picture: 1, size: [200, 100], end: "sent" })];
  it("come only when a step is opened, with the place of the click on them", async () => {
    const f = await trail(seen());
    expect(f.calls.map(c => c[0])).not.toContain("computer_trail_picture");
    await f.press(f.find(t("computer.trail.show"))[1]);
    expect(f.calls.filter(c => c[0] === "computer_trail_picture")).toEqual([["computer_trail_picture", { id: 1 }]]);
    expect(f.image()).toMatchObject({ src: "data:image/png;base64,UE5H", alt: "Picture for this step: Click at 50, 25 in Notes" });
    expect(f.root.all().find(n => n.className === "cc-trail-point")).toMatchObject({ style: { left: "25%", top: "25%" }, attrs: { "aria-hidden": "true" } });
    const image = f.image()!;
    expect(focused!.textContent).toBe(t("computer.trail.hide"));
    expect(focused!.attrs["aria-expanded"]).toBe("true");
    expect(f.root.contains(focused!)).toBe(true);
    await f.press(f.find(t("computer.trail.hide"))[0]);
    expect([f.image(), image.src]).toEqual([undefined, undefined]);
    await f.press(f.find(t("computer.trail.show"))[0]);
    expect(f.root.all().some(n => n.className === "cc-trail-point")).toBe(false);
  });
  it("have no mark for a place that is not on them", async () => {
    for (const point of [[-1, 5], [5, -1], [201, 5], [5, 101]] as Array<[number, number]>) {
      const f = await trail([step(2, "click", { point, picture: 1, size: [200, 100] })]);
      await f.press(f.find(t("computer.trail.show"))[0]);
      expect([!!f.image(), f.root.all().some(n => n.className === "cc-trail-point")], String(point)).toEqual([true, false]);
    }
  });
  it("go from the page when native no longer has them", async () => {
    const f = await trail(seen());
    await f.press(f.find(t("computer.trail.show"))[0]);
    const image = f.image()!;
    f.native.steps = [step(1, "screenshot", { gone: true })];
    await f.tell();
    expect([f.image(), image.src]).toEqual([undefined, undefined]);
    expect(f.rows()[0]).toContain(t("computer.look.gone"));
    f.native.steps = seen(); f.native.png = {};
    await f.tell();
    await f.press(f.find(t("computer.trail.show"))[0]);
    expect([f.image(), f.status()]).toEqual([undefined, t("computer.look.gone")]);
  });
  it("shows only the picture that was opened last", async () => {
    const f = await trail([step(1, "screenshot", { picture: 1 }), step(3, "screenshot", { picture: 3 })]);
    const slow = deferred<string | null>();
    f.native.png = { 1: slow.promise, 3: "Uw==" };
    await f.press(f.find(t("computer.trail.show"))[0]);
    await f.press(f.find(t("computer.trail.show"))[0]); // the other one: the first says "Hide" now
    slow.resolve(null); // the late answer is about a picture nobody looks at any more
    await settle();
    expect(f.root.all().filter(n => n.tag === "img").map(n => n.src)).toEqual(["data:image/png;base64,Uw=="]);
    expect(f.status()).toBe("");
  });
  it("are kept only when the person ticks the box, and only while a session runs", async () => {
    const f = await trail([], false);
    expect([f.box.disabled, f.box.checked]).toEqual([true, false]);
    await f.tick(true);
    expect([f.native.pictures, f.box.checked]).toEqual([false, false]);
    f.made.update(true);
    await settle();
    expect(f.box.disabled).toBe(false);
    await f.tick(true);
    expect([f.native.pictures, f.box.checked, f.box.disabled]).toEqual([true, true, false]);
    f.native.pictures = false; // a new session: native asks anew
    await f.tell();
    expect(f.box.checked).toBe(false);
    f.native.fails = "computer_trail";
    await f.tick(true);
    expect([f.native.pictures, f.box.checked]).toEqual([false, false]);
  });
  it("turning them off takes an open one away at once", async () => {
    const f = await trail(seen());
    f.native.pictures = true;
    await f.tell();
    await f.press(f.find(t("computer.trail.show"))[0]);
    const image = f.image()!;
    await f.tick(false);
    expect([f.native.pictures, image.src, f.image()]).toEqual([false, undefined, undefined]);
  });
  it("deleting removes them here and in native, and the keyboard is not lost", async () => {
    const f = await trail(seen());
    await f.press(f.find(t("computer.trail.show"))[1]);
    const image = f.image()!;
    f.native.fails = "computer_trail_delete";
    await f.press(f.find(t("computer.trail.delete"))[0]);
    expect([f.status(), f.rows().length, image.src]).toEqual([t("computer.look.deleteFailed"), 2, undefined]);
    expect(focused!.textContent).toBe(t("computer.trail.delete"));
    f.native.fails = "";
    await f.press(f.find(t("computer.trail.delete"))[0]);
    expect([f.status(), f.rows(), f.native.steps, f.image()]).toEqual([t("computer.trail.deleted"), [], [], undefined]);
    expect(focused!.textContent).toBe(t("computer.trail.title"));
  });
  it("nothing stays when the pane goes", async () => {
    const f = await trail(seen());
    await f.press(f.find(t("computer.trail.show"))[0]);
    const image = f.image()!, before = f.calls.length;
    f.made.dispose();
    await f.tell();
    expect([image.src, f.rows(), f.calls.length, f.quiet.mock.calls.length]).toEqual([undefined, [], before, 1]);
  });
  it("nothing comes after the pane went", async () => {
    const f = await trail(seen());
    const slow = deferred<unknown>(), late = deferred<unknown>();
    f.answer(cmd => (cmd === "computer_trail_picture" ? slow.promise : cmd === "computer_trail" ? late.promise : undefined));
    await f.press(f.find(t("computer.trail.show"))[0]);
    await f.tell();
    f.made.dispose();
    slow.resolve("UE5H");
    late.resolve({ pictures: true, steps: [step(9, "scroll")] });
    await settle();
    expect([f.image(), f.rows(), f.box.checked]).toEqual([undefined, [], false]);
  });
  it("a second press on Delete while the first is under way does nothing", async () => {
    const f = await trail(seen());
    const slow = deferred<unknown>();
    f.answer(cmd => (cmd === "computer_trail_delete" ? slow.promise : undefined));
    const remove = f.find(t("computer.trail.delete"))[0];
    await f.press(remove);
    expect(remove.disabled).toBe(true);
    await f.press(remove);
    expect(f.calls.filter(c => c[0] === "computer_trail_delete")).toHaveLength(1);
    slow.resolve(null);
    await settle();
    expect(remove.disabled).toBe(false);
  });
});

describe("while something is on its way", () => {
  it("reads once more what changed during a reading", async () => {
    const f = await trail();
    const held = deferred<void>(), first = [step(1, "click")];
    const answers: Array<Promise<unknown>> = [held.promise.then(() => ({ pictures: false, steps: first }))];
    f.answer(() => answers.shift());
    await f.tell();
    const during = f.calls.length;
    await f.tell(); await f.tell();
    expect(f.calls).toHaveLength(during); // never two at once
    answers.push(Promise.resolve({ pictures: false, steps: [...first, step(2, "scroll")] }));
    held.resolve();
    await settle();
    expect(f.rows()).toHaveLength(2);
  });
  it("a second press on the box changes nothing, and the box shows what holds", async () => {
    const f = await trail();
    const held = deferred<void>();
    f.answer((cmd, args) => (cmd === "computer_trail" && args?.pictures === true ? held.promise.then(() => { f.native.pictures = true; return { pictures: true, steps: [] }; }) : undefined));
    await f.tick(true);
    await f.tick(false);
    expect([f.box.checked, f.box.disabled]).toEqual([true, false]); // switched off it would lose the keyboard
    held.resolve();
    await settle();
    expect([f.native.pictures, f.box.checked]).toEqual([true, true]);
    expect(f.calls.filter(c => (c[1] as { pictures?: boolean } | undefined)?.pictures !== undefined)).toHaveLength(1);
  });
  it("calls an app by its name as soon as that is known", async () => {
    const names: Record<string, string> = {};
    const made = createTrail({ t, appName: id => names[id] ?? id, listen: async () => () => undefined, invoke: async () => ({ pictures: false, steps: [step(1, "screenshot")] }) });
    made.update(true);
    await settle();
    const row = () => (made.element as unknown as NodeStub).all().find(n => n.tag === "li")!.children[0].textContent;
    expect(row()).toMatch(/Picture of com\.example\.notes$/);
    names[NOTES] = "Notes";
    made.update(true);
    expect(row()).toMatch(/Picture of Notes$/);
  });
});

describe("in the computer pane", () => {
  const status = (): ComputerStatus => ({
    generation: "1", supported: true, accessibility: true, screenRecording: true, allowApps: [NOTES],
    apps: [{ bundleId: NOTES, name: "Notes", blocked: null }], session: { id: "s", actions: 0, maxActions: 50, remainingSecs: 600, readGranted: false },
  });
  async function pane(...flags: string[]) {
    vi.stubGlobal("localStorage", { getItem: (k: string) => (flags.some(f => k === `bv.flags.${f}`) ? "1" : null) });
    const calls: string[] = [];
    const made = createComputerPane({
      t, gate: vi.fn(),
      invoke: async cmd => {
        calls.push(cmd);
        return cmd === "computer_status" ? { ...status(), ...(calls.includes("computer_session_stop") ? { session: null } : {}) } : cmd === "computer_trail" ? { pictures: false, steps: [step(1, "screenshot")] } : undefined;
      },
    });
    await made.refresh();
    await settle();
    const root = made.element as unknown as NodeStub;
    return { made, calls, root, part: (cls: string) => root.all().find(n => n.className === cls) };
  }
  it("is not there and asks native for nothing while its switch is off", async () => {
    const f = await pane("computerReview");
    expect([f.part("cc-trail"), f.calls.filter(c => c.startsWith("computer_trail"))]).toEqual([undefined, []]);
    expect(f.part("cc-review")).toBeTruthy();
    f.made.dispose();
  });
  it("shows the steps with the app's name and takes the place of the older list", async () => {
    const f = await pane("computerTrail", "computerReview");
    expect(f.part("cc-review")).toBeUndefined();
    const own = f.part("cc-trail")!;
    expect(own.all().some(n => n.textContent.endsWith("Picture of Notes"))).toBe(true);
    const box = own.all().find(n => n.type === "checkbox")!;
    expect(box.disabled).toBe(false);
    await f.made.stop();
    expect(box.disabled).toBe(true); // no session, no new pictures
    f.made.dispose();
    expect(own.all().filter(n => n.tag === "li")).toEqual([]);
  });
});
