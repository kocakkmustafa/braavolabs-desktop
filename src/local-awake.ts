import type { Translator } from "./i18n";
import { DEFAULT_OLLAMA_HOST, resolveOllamaHost } from "./local";

// One explicit foreground send only. The webview can revoke the screen lock
// independently. Never retry, persist a preference or change power settings.
export function mountLocalAwake(t: Translator, host = resolveOllamaHost()) {
  if (host !== DEFAULT_OLLAMA_HOST && host !== "http://127.0.0.1:11434") return null;
  let wake: WakeLock;
  try {
    if (globalThis.localStorage?.getItem("bv.flags.localAwake") !== "1") return null;
    wake = navigator.wakeLock;
    if (typeof wake?.request !== "function") return null;
  } catch { return null; }

  const element = document.createElement("label");
  const box = document.createElement("input");
  const text = document.createElement("span");
  const status = document.createElement("span");
  const warning = document.createElement("span");
  warning.setAttribute("role", "status");
  box.type = "checkbox";
  text.textContent = t("awake.next");
  status.setAttribute("role", "status");
  element.append(box, text, status, warning);
  element.hidden = true;

  let selected = false;
  let ticket: symbol | undefined;
  let end: (() => void) | undefined;
  // Keep the notice scoped to this turn even after the lock itself is gone.
  // Visibility loss and sentinel release are not evidence of system sleep.
  let notice: symbol | undefined;
  const interrupted = () => {
    const owner = notice;
    reset();
    if (owner) {
      notice = owner;
      status.textContent = t("awake.interrupted");
    }
  };
  const hidden = () => { if (document.hidden) interrupted(); };
  const release = async (lock: WakeLockSentinel) => {
    try { await lock.release(); }
    catch { warning.textContent = t("awake.failed"); }
  };
  const reset = () => {
    document.removeEventListener("visibilitychange", hidden);
    ticket = notice = undefined;
    selected = box.checked = false;
    end?.();
    status.textContent = "";
  };
  box.addEventListener("click", event => {
    if (!event.isTrusted || element.hidden || document.hidden) { reset(); return; }
    if (!box.checked) { interrupted(); return; }
    document.addEventListener("visibilitychange", hidden);
    selected = true;
  });

  function take() {
    if (!selected || !box.checked || element.hidden || document.hidden) return undefined;
    selected = false;
    ticket = notice = Symbol();
    status.textContent = "";
    return ticket;
  }

  function start(choice: symbol, signal: AbortSignal) {
    if (choice !== ticket || signal.aborted || document.hidden || element.hidden || !box.checked) return;
    ticket = undefined;
    status.textContent = t("awake.pending");
    let sentinel: WakeLockSentinel | undefined;
    const finish = () => {
      if (end !== finish) return;
      end = undefined;
      signal.removeEventListener("abort", finish);
      document.removeEventListener("visibilitychange", hidden);
      box.checked = false;
      status.textContent = "";
      if (sentinel && !sentinel.released) void release(sentinel);
    };
    const lost = () => {
      if (end !== finish) return;
      finish();
      status.textContent = t("awake.interrupted");
    };
    end = finish;
    signal.addEventListener("abort", finish, { once: true });
    // A slow permission response must never delay inference or outlive Stop.
    void (async () => {
      try {
        const lock = await wake.request("screen");
        if (end !== finish) { await release(lock); return; }
        sentinel = lock;
        if (lock.released) { lost(); return; }
        lock.addEventListener("release", lost, { once: true });
        status.textContent = t("awake.active");
      } catch { lost(); }
    })();
    return () => {
      finish();
      if (notice === choice) {
        notice = undefined;
        status.textContent = "";
      }
    };
  }

  return {
    element, take, start, reset,
    show(local: boolean) { element.hidden = !local; if (!local) reset(); },
    clearPending(choice: symbol) {
      if (choice === ticket) reset();
      if (choice === notice) {
        notice = undefined;
        status.textContent = "";
      }
    },
  };
}
