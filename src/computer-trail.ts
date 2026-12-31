// BIL-08: the steps of a computer-control session as native carried them out (src-tauri/src/computer_trail.rs),
// for the person at this computer. OFF: the pane makes it only behind its flag, and native records nothing
// before it is asked. A picture comes to the page only when its step is opened, and it goes with the step.
import { z } from "zod";
import { tauriListen, type Listen } from "./computer-step-review";
import { formatTime, type Translator } from "./i18n";

export const TRAIL_EVENT = "computer-trail";
/** Needs no other switch: it shows whatever is done in a session. */
export function trailOn(): boolean {
  try { return globalThis.localStorage?.getItem("bv.flags.computerTrail") === "1"; }
  catch { return false; }
}

const pair = z.tuple([z.number(), z.number()]);
const stepSchema = z.object({
  id: z.number().int().positive(),
  at: z.number().nonnegative(),
  op: z.string(),
  app: z.string().optional(),
  by: z.discriminatedUnion("kind", [z.object({ kind: z.literal("pane") }), z.object({ kind: z.literal("run") }), z.object({ kind: z.literal("program"), name: z.string() })]).optional(),
  background: z.boolean(),
  point: pair.optional(),
  chars: z.number().int().nonnegative().optional(),
  keys: z.string().optional(),
  end: z.enum(["running", "done", "sent", "notDone", "unknown"]),
  picture: z.number().int().positive().optional(),
  size: pair.optional(),
  gone: z.boolean(),
});
const viewSchema = z.object({ pictures: z.boolean(), steps: z.array(stepSchema) });
export type TrailStep = z.infer<typeof stepSchema>;

export interface TrailDeps {
  t: Translator;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** What the person calls an app. */
  appName: (bundleId: string) => string;
  listen?: Listen;
}

const MARKS: Readonly<Record<string, string>> = { taken: "review.taken", returned: "review.returned", stopped: "computer.trail.stopped", ended: "computer.trail.ended" };
const ACTS: Readonly<Record<string, string>> = { screenshot: "picture", click: "click", double_click: "double", right_click: "right", type: "type", scroll: "scroll", look: "look", open: "open" };

/** What was done, in one line. */
export function stepText(t: Translator, step: TrailStep, appName: (id: string) => string): string {
  if (Object.hasOwn(MARKS, step.op)) return t(MARKS[step.op]);
  const app = step.app === undefined ? "" : appName(step.app);
  if (step.op === "key") return step.keys ? t("computer.trail.key", { app, keys: step.keys }) : t("computer.trail.keyHidden", { app });
  if (!Object.hasOwn(ACTS, step.op)) return `${step.op} · ${app}`; // a newer native says more than this page knows
  const [x, y] = step.point ?? ["?", "?"];
  return t(`computer.trail.${ACTS[step.op]}`, { app, x: String(x), y: String(y), n: String(step.chars ?? "?") });
}

export function createTrail(deps: TrailDeps) {
  const { t, invoke, appName } = deps;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const button = (label: string, act: () => void, cls = "set-btn") => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", act);
    return b;
  };
  const root = el("section", "cc-trail");
  const title = el("h3", "rail-section-label", t("computer.trail.title"));
  title.tabIndex = -1; // where the keyboard goes when a button is gone
  const label = el("label", "cc-app");
  const box = el("input", "");
  box.type = "checkbox";
  box.disabled = true;
  label.append(box, el("span", "", t("computer.trail.pictures")));
  const list = el("ol", "cc-trail-list");
  list.tabIndex = 0; // it scrolls, also when no step has a button
  list.setAttribute("aria-label", t("computer.trail.title"));
  const status = el("p", "cp-sub"); status.setAttribute("role", "status");
  const remove = button(t("computer.trail.delete"), () => void forget(), "set-btn cc-delete");
  remove.hidden = true;
  root.append(title, el("p", "cp-hint", t("computer.trail.note")), label, el("p", "cp-hint", t("computer.trail.picturesNote")), status, list, remove);
  const say = (text: string, error = false) => { status.textContent = text; status.className = error ? "cp-error" : "cp-sub"; };

  let steps: TrailStep[] = [];
  let drawn = "";
  let live = false;
  let busy = false; // a change the person made is on its way
  let disposed = false;
  let opened: { step: number; picture: number; image?: HTMLImageElement } | undefined;
  let toggles = new Map<number, HTMLButtonElement>();

  const close = () => {
    opened?.image?.removeAttribute("src");
    opened = undefined;
  };
  // The box is not switched off while its own change is on its way: the keyboard would lose it.
  const settle = () => { box.disabled = !live; remove.disabled = busy; };

  function draw(): void {
    // The keyboard stays at the same step, and the list where it was scrolled to.
    const top = list.scrollTop;
    const at = [...toggles].find(([, b]) => b === document.activeElement)?.[0];
    toggles = new Map();
    list.replaceChildren(...steps.map(step => {
      const row = el("li", "cc-trail-step");
      const text = stepText(t, step, appName);
      row.append(el("div", "", `${formatTime(step.at)} · ${text}`));
      if (!Object.hasOwn(MARKS, step.op)) {
        const how = [
          ...(step.background ? [t("computer.trail.behind")] : []),
          ...(step.by?.kind === "run" ? [t("computer.trail.run")] : step.by?.kind === "program" ? [t("computer.trail.program", { name: step.by.name })] : []),
        ];
        row.append(el("div", step.end === "unknown" ? "cc-missing" : "cp-sub", t(`computer.trail.${step.end}`)));
        if (how.length) row.append(el("div", "cp-sub", how.join(" · ")));
        if (step.op === "look" && step.end === "done") row.append(el("div", "cp-sub", t("computer.trail.lookReport")));
        if (step.gone) row.append(el("div", "cp-sub", t("computer.look.gone")));
      }
      if (step.picture !== undefined) {
        const shown = opened?.step === step.id;
        const toggle = button(t(`computer.trail.${shown ? "hide" : "show"}`), () => void show(step));
        toggle.setAttribute("aria-expanded", String(shown));
        toggles.set(step.id, toggle);
        row.append(toggle);
        if (shown && opened?.image) row.append(framed(opened.image, step));
      }
      return row;
    }));
    list.scrollTop = top;
    remove.hidden = !steps.length;
    if (at !== undefined) (toggles.get(at) ?? title).focus({ preventScroll: true });
  }

  /** The picture, and on it the place an input went to. */
  function framed(image: HTMLImageElement, step: TrailStep): HTMLElement {
    const frame = el("div", "cc-trail-frame");
    image.alt = t("computer.trail.alt", { step: stepText(t, step, appName) });
    frame.append(image);
    const [x, y] = step.point ?? [];
    const [width, height] = step.size ?? [];
    if (x !== undefined && y !== undefined && width && height && x >= 0 && y >= 0 && x <= width && y <= height) {
      const mark = el("span", "cc-trail-point");
      mark.setAttribute("aria-hidden", "true"); // the text of the step says where
      mark.style.left = `${(x / width) * 100}%`;
      mark.style.top = `${(y / height) * 100}%`;
      frame.append(mark);
    }
    return frame;
  }

  async function show(step: TrailStep): Promise<void> {
    if (disposed || step.picture === undefined) return;
    const was = opened?.step;
    close();
    if (was === step.id) { draw(); return; }
    const mine: NonNullable<typeof opened> = { step: step.id, picture: step.picture };
    opened = mine;
    draw();
    const png = await invoke("computer_trail_picture", { id: step.picture }).catch(() => null);
    if (opened !== mine) return; // another one, or none: closed, deleted, or the pane is gone
    if (typeof png !== "string" || !png) {
      close();
      draw();
      say(t("computer.look.gone"), true);
      return;
    }
    mine.image = el("img", "cc-shot");
    mine.image.src = `data:image/png;base64,${png}`;
    draw();
  }

  /** What is drawn: the steps, and what their apps are called now. */
  const keyOf = (all: TrailStep[]) => JSON.stringify([all, all.map(s => s.app && appName(s.app))]);
  function take(raw: unknown): void {
    const view = viewSchema.parse(raw);
    box.checked = view.pictures;
    const now = keyOf(view.steps);
    if (now === drawn) return;
    drawn = now;
    steps = view.steps;
    // A picture that native dropped does not stay on the page.
    if (opened && !steps.some(s => s.id === opened?.step && s.picture === opened.picture)) close();
    draw();
    say(steps.length ? "" : t("computer.trail.empty"));
  }

  let reading: Promise<void> | undefined;
  let again = false;
  /** One reading at a time; what changes meanwhile is read once more. */
  function read(): Promise<void> {
    again = true;
    reading ??= (async () => {
      try {
        while (again && !disposed) {
          again = false;
          const raw = await invoke("computer_trail");
          if (disposed) return;
          take(raw);
        }
      } catch {
        // Nothing is shown that native may not hold any more.
        if (disposed) return;
        close();
        steps = [];
        drawn = "";
        draw();
        say(t("computer.trail.failed"), true);
      } finally { reading = undefined; }
    })();
    return reading;
  }

  box.addEventListener("change", () => void (async () => {
    if (disposed) return;
    if (busy || !live) { box.checked = !box.checked; return; }
    busy = true;
    settle();
    if (!box.checked) { close(); draw(); }
    try {
      await invoke("computer_trail", { pictures: box.checked });
    } catch { box.checked = !box.checked; }
    if (disposed) return;
    await read();
    busy = false;
    settle();
  })());

  async function forget(): Promise<void> {
    if (disposed || busy) return;
    const held = document.activeElement === remove;
    busy = true;
    settle();
    close();
    draw();
    const gone = await invoke("computer_trail_delete").then(() => true, () => false);
    if (disposed) return;
    await read();
    if (disposed) return;
    busy = false;
    settle();
    if (gone) say(t("computer.trail.deleted")); else say(t("computer.look.deleteFailed"), true);
    if (held) (remove.hidden ? title : remove).focus();
  }

  // Listen first, so that nothing between the first reading and the listening is missed.
  const heard = Promise.resolve().then(() => (deps.listen ?? tauriListen)(TRAIL_EVENT, () => void read())).catch(() => () => undefined);
  void heard.then(() => read());

  return {
    element: root,
    /** Whether a session runs: only then can pictures be asked for. The names of the apps may have changed too. */
    update(now: boolean) {
      if (disposed) return;
      const changed = live !== now;
      live = now;
      settle();
      if (changed) void read();
      else if (steps.length && keyOf(steps) !== drawn) { drawn = keyOf(steps); draw(); }
    },
    dispose() {
      disposed = true;
      close();
      list.replaceChildren();
      void heard.then(off => off());
    },
  };
}
