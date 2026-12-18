import type { Translator } from "./i18n";

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

// The only renderer action is showing/removing the native menu. Choosing
// Background is a separate native menu click, never a change to Close.
export function mountSessionMenu(t: Translator, invoke: Invoke | undefined, disposed: () => boolean) {
  if (!invoke) return null;
  try {
    if (globalThis.localStorage?.getItem("bv.flags.sessionMenu") !== "1") return null;
  } catch { return null; }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "set-btn";
  button.disabled = true;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  let visible = false;
  let busy = false;

  async function update(enabled: boolean | null) {
    if (disposed() || busy) return;
    busy = button.disabled = true;
    try {
      const state = await invoke!("session_menu", { enabled });
      if (disposed()) return;
      if (typeof state !== "boolean" || (enabled !== null && state !== enabled)) throw Error();
      visible = state;
      button.textContent = t(visible ? "sessionMenu.remove" : "sessionMenu.add");
      status.textContent = "";
      button.disabled = false;
    } catch {
      if (disposed()) return;
      status.textContent = t("sessionMenu.failed");
      button.disabled = enabled === null;
      button.hidden = enabled === null;
    } finally { busy = false; }
  }

  button.addEventListener("click", event => {
    if (event.isTrusted && !button.disabled) void update(!visible);
  });
  void update(null);
  return { button, status };
}
