import type { Translator } from "./i18n";
import type { Listen } from "./computer-step-review";
import type { KVStorage } from "./prefs";

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;
type State = "off" | "idle" | "awake" | "failed";
interface View { supported: boolean; state: State; battery: boolean }

const KEY = "bv.prefs.keepAwake";
/** The app takes the page's word for five minutes only, so it is said again while the work lasts. */
const AGAIN_MS = 60_000;

const isView = (v: unknown): v is View => {
  const view = v as View | null;
  return typeof view === "object" && view !== null && typeof view.supported === "boolean"
    && typeof view.battery === "boolean" && ["off", "idle", "awake", "failed"].includes(view.state);
};

/**
 * MOB-05: "keep this Mac awake while work runs". OFF until the person turns it on, and saved. The app
 * itself decides whether work runs and holds the request; the page only says when an answer is on its
 * way. The row stays hidden where the system cannot do it.
 */
export function mountKeepAwake(t: Translator, invoke: Invoke | undefined, listen: Listen, storage: () => KVStorage, disposed: () => boolean) {
  if (!invoke) return null;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "toggle";
  toggle.setAttribute("aria-label", t("keepAwake.title"));
  const status = document.createElement("div");
  status.className = "storage-notice";
  status.setAttribute("role", "status");
  const unsaved = document.createElement("div");
  unsaved.className = "storage-notice";
  unsaved.setAttribute("role", "status");
  // In the title bar for as long as the Mac is really held awake.
  const chip = document.createElement("span");
  chip.className = "chip";
  chip.textContent = t("keepAwake.chip");
  chip.hidden = true;
  const root = document.createElement("div");
  root.hidden = true;

  let on = false;
  let changing = false;
  let working = 0;
  let again: ReturnType<typeof setInterval> | undefined;
  let unlisten: (() => void) | undefined;

  const show = (view: View) => {
    on = view.state !== "off";
    root.hidden = !view.supported;
    chip.hidden = view.state !== "awake";
    toggle.classList.toggle("on", on);
    toggle.setAttribute("aria-pressed", String(on));
    status.textContent = view.state === "off" ? ""
      : view.state === "awake" && view.battery ? `${t("keepAwake.awake")} ${t("keepAwake.battery")}`
      : t(`keepAwake.${view.state}`);
  };
  const say = (busy: boolean) => { void invoke("keep_awake_page", { busy }).catch(() => {}); };
  /** Says that the page works, and goes on saying it; or that it does not. */
  const tell = () => {
    clearInterval(again);
    again = undefined;
    if (on && working > 0 && !disposed()) {
      say(true);
      again = setInterval(() => say(true), AGAIN_MS);
    }
  };
  // What the app said while it was being asked: newer than the answer.
  let heard: View | undefined;
  const set = async (wanted: boolean | null) => {
    if (changing || disposed()) return false;
    changing = toggle.disabled = true;
    heard = undefined;
    try {
      const view = await invoke("keep_awake", { on: wanted });
      if (disposed()) return false;
      if (!isView(view) || (wanted !== null && view.supported && (view.state !== "off") !== wanted)) throw new Error();
      show(view);
      if (on && heard) show(heard);
      tell();
      return true;
    } catch {
      if (!disposed() && wanted) status.textContent = t("keepAwake.failed");
      return false;
    } finally { changing = toggle.disabled = false; }
  };
  toggle.addEventListener("click", event => {
    if (!event.isTrusted || toggle.disabled) return;
    void set(!on).then(done => {
      if (!done) return;
      let kept = false;
      try { storage().setItem(KEY, on ? "1" : "0"); kept = true; } catch { /* for this session only */ }
      unsaved.textContent = kept ? "" : t("settings.preferenceUnsaved");
    });
  });
  void listen("keep-awake://state", event => {
    if (disposed() || !isView(event.payload) || event.payload.state === "off") return;
    if (changing) heard = event.payload;
    else if (on) show(event.payload); // one that was on its way when the person turned it off
  }).then(stop => { if (disposed()) stop(); else unlisten = stop; }).catch(() => {});
  let saved = false;
  try { saved = storage().getItem(KEY) === "1"; } catch { /* off */ }
  void set(saved ? true : null);

  return {
    toggle, status, unsaved, chip, root,
    /** An answer is on its way, until the returned function is called or `signal` stops it. */
    begin(signal: AbortSignal): () => void {
      if (signal.aborted) return () => {};
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        signal.removeEventListener("abort", end);
        working -= 1;
        if (working > 0) return;
        clearInterval(again);
        again = undefined;
        if (on) say(false);
      };
      signal.addEventListener("abort", end);
      working += 1;
      if (working === 1) tell();
      return end;
    },
    dispose() {
      if (again !== undefined) say(false);
      clearInterval(again);
      again = undefined;
      unlisten?.();
      unlisten = undefined;
    },
  };
}
