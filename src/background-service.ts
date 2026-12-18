import type { Translator } from "./i18n";

type Invoke = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
type Action = "start" | "stop" | "status";

export function mountService(
  t: Translator,
  invoke: Invoke | undefined,
  enabled: boolean,
  disposed: () => boolean,
  reconnect: () => Promise<void>,
) {
  if (!enabled || !invoke) return null;
  const button = document.createElement("button");
  const refresh = document.createElement("button");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  refresh.type = button.type = "button";
  refresh.className = button.className = "set-btn";
  refresh.textContent = t("panel.refresh");
  let busy = false;
  let next: Action = "status";
  const labels = new Map([
    ["off", "panel.err.not-running"],
    ["running", "panel.status.running"],
    ["external", "service.external"],
    ["unavailable", "service.unavailable"],
    ["unverified", "service.unknown"],
    ["stopping", "service.stopping"],
  ]);
  async function update(action: Action) {
    if (busy || disposed()) return;
    busy = button.disabled = refresh.disabled = true;
    status.textContent = t("panel.running");
    next = "status";
    try {
      const result = await invoke!("background_service", { action });
      if (disposed()) return;
      const value =
        action === "status"
          ? result
          : await invoke!("background_service", { action: "status" });
      if (disposed()) return;
      const key = typeof value === "string" && labels.get(value);
      if (!key) throw Error();
      const cancelled = result === "cancelled";
      const failed =
        action !== "status" &&
        !cancelled &&
        (action === "start"
          ? result !== "running" || value !== "running"
          : result !== "off" || value !== "off");
      const prefix = cancelled
        ? t("panel.taskStatus.CANCELLED")
        : failed
          ? t("service.failed")
          : "";
      status.textContent = [prefix, t(key)].filter(Boolean).join(" · ");
      next =
        value === "off"
          ? "start"
          : value === "running" ||
              value === "unverified" ||
              value === "stopping"
            ? "stop"
            : "status";
      if (action !== "status" && !cancelled) await reconnect();
    } catch {
      if (!disposed()) status.textContent = t("service.failed");
    } finally {
      busy = false;
      if (!disposed()) {
        button.textContent = t(
          next === "start" ? "service.start" : "chat.stop",
        );
        button.disabled = button.hidden = next === "status";
        refresh.disabled = false;
      }
    }
  }
  button.addEventListener("click", (e) => {
    if (e.isTrusted && next !== "status") void update(next);
  });
  refresh.addEventListener("click", (e) => {
    if (e.isTrusted) void update("status");
  });
  button.hidden = true;
  return { button, refresh, status, probe: () => update("status") };
}
