// BIL-02 with BIL-04: an agent's own look at an app that runs as a trial here. OFF: the flag only shows
// it, the native build switch is the barrier. Here: what native says about a look, and the pictures of
// one run's report. The pictures stay on this computer; the page gets one only when the user opens it.
import { z } from "zod";
import { formatTime, type Translator } from "./i18n";

export type LookInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Needs the app trial and the screen of the waiting steps too. */
export function looksOn(): boolean {
  try { return ["computerLook", "appTrial", "computerEffect"].every(f => globalThis.localStorage?.getItem(`bv.flags.${f}`) === "1"); }
  catch { return false; }
}

/** Native takes a picture now, under a yes that holds. */
export const LOOK_EVENT = "computer-look";
const count = z.number().int().positive();
const lookSchema = z.object({ app: z.string().min(1), used: count, of: count });
export const lookNow = (raw: unknown) => lookSchema.safeParse(raw).data ?? null;

/** Why there is no picture (`Why` in src-tauri/src/computer_look.rs), and its sentence. */
export const NO_PICTURE = {
  no_picture_permission: "noPermission", no_picture_password: "noPassword", no_picture_window: "noWindow", no_picture_other_window: "noOtherWindow", no_picture_unread: "noPicture",
  no_picture_changed: "changedMeanwhile", no_picture_capture: "noCapture", no_picture_ended: "overBefore", no_picture_too_long: "tooLong", no_picture_no_answer: "noAnswer",
} as const;
export type NoPicture = keyof typeof NO_PICTURE;
export const isNoPicture = (end: string): end is NoPicture => Object.hasOwn(NO_PICTURE, end);
export const SIGHT_ENDS = ["picture", "opened", "declined", "not_shown", ...Object.keys(NO_PICTURE) as NoPicture[]] as const;
export type SightEnd = (typeof SIGHT_ENDS)[number];

const listSchema = z.array(z.object({ id: z.string().min(1), number: count, attempt: z.string() }));
type Kept = z.infer<typeof listSchema>[number];

/** The pictures of one run. Hidden while there are none. */
export function createLookReport({ t, invoke, runId }: { t: Translator; invoke: LookInvoke; runId: string }) {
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
  const root = el("section", "cc-look-report");
  root.hidden = true;
  const title = el("h3", "rail-section-label", t("computer.look.reportTitle"));
  title.tabIndex = -1; // where the keyboard goes when the buttons are gone
  const note = el("p", "cp-hint", t("computer.look.reportNote"));
  const list = el("div", "cp-inline");
  const place = el("div", "");
  const status = el("p", "cp-sub"); status.setAttribute("role", "status");
  const remove = button(t("computer.look.delete"), () => void forget(), "set-btn cc-delete");
  root.append(title, note, list, place, remove, status);

  let disposed = false;
  let asked = 0; // only the picture that was opened last is shown
  let shown: HTMLImageElement | undefined;
  const drop = () => {
    asked++;
    shown?.removeAttribute("src");
    shown = undefined;
    place.replaceChildren();
  };

  async function read(): Promise<void> {
    const kept = listSchema.parse(await invoke("computer_look_pictures", { runId }));
    if (disposed) return;
    // Another step of the run, or the same one started again, can have the same number.
    const twice = (k: Kept) => kept.some(o => o !== k && o.number === k.number);
    const when = (k: Kept) => { const at = Date.parse(k.attempt); return Number.isFinite(at) ? formatTime(at) : k.attempt; };
    list.replaceChildren(...kept.map(k =>
      button(t("computer.look.picture", { n: String(k.number) }) + (twice(k) ? ` · ${when(k)}` : ""), () => void show(k))));
    note.hidden = remove.hidden = !kept.length;
    if (kept.length) root.hidden = false;
  }

  async function show(kept: Kept): Promise<void> {
    if (disposed || remove.disabled) return;
    drop();
    const mine = asked;
    status.textContent = "";
    const png = await invoke("computer_look_picture", { runId, id: kept.id }).catch(() => null);
    if (disposed || mine !== asked) return;
    if (typeof png !== "string" || !png) { status.textContent = t("computer.look.gone"); return; }
    shown = el("img", "cc-shot");
    shown.alt = t("computer.look.alt", { n: String(kept.number) });
    shown.src = `data:image/png;base64,${png}`;
    place.replaceChildren(shown);
  }

  async function forget(): Promise<void> {
    if (disposed || remove.disabled) return;
    const held = document.activeElement === remove;
    remove.disabled = true;
    drop();
    status.textContent = "";
    const gone = await invoke("computer_look_delete", { runId }).then(all => all === true, () => false);
    if (disposed) return;
    await read().catch(() => undefined); // what is still there, also after a failure
    if (disposed) return;
    remove.disabled = false;
    status.textContent = t(gone ? "computer.look.deleted" : "computer.look.deleteFailed");
    if (held) (remove.hidden ? title : remove).focus();
  }

  return {
    element: root,
    refresh: () => read().catch(() => undefined),
    dispose: () => { disposed = true; drop(); list.replaceChildren(); },
  };
}
