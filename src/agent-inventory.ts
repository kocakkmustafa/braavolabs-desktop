import type { Translator } from "./i18n";
import { settleWithin, STOP_STEP_TIMEOUT_MS } from "./hard-stop";

type Command = "claude" | "codex" | "gemini";
export function inventoryRows(raw: unknown) {
  const data = raw as { agents?: unknown; partial?: unknown } | null;
  if (!Array.isArray(data?.agents) || data.agents.length > 768 || typeof data.partial !== "boolean") return null;
  const rows: { command: Command; name: string }[] = [];
  for (const entry of data.agents) {
    const { name, command } = entry ?? {};
    if (!["claude", "codex", "gemini"].includes(command) || typeof name !== "string" ||
        !/^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,63}$/u.test(name) || /[A-Za-z0-9_-]{32}|(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6}/.test(name)) return null;
    rows.push({ command, name });
  }
  return { rows, partial: data.partial };
}

export function agentInventory(t: Translator, invoke: (cmd: string) => Promise<unknown>, current: () => boolean) {
  const host = document.createElement("div");
  host.className = "cp-field";
  const title = document.createElement("b");
  title.textContent = t("inventory.agents");
  const refresh = document.createElement("button");
  refresh.className = "set-btn";
  refresh.textContent = t("changes.refresh");
  const list = document.createElement("div");
  list.setAttribute("role", "status");
  host.append(title, refresh, list);
  refresh.onclick = async () => {
    if (!current() || refresh.disabled) return;
    refresh.disabled = true;
    list.textContent = t("update.checking");
    try {
      const reply = await settleWithin(invoke("local_agent_inventory"), STOP_STEP_TIMEOUT_MS);
      if (!current()) return;
      const data = reply.ok && inventoryRows(reply.value);
      if (!data) { list.textContent = t("update.failed"); return; }
      list.textContent = data.partial ? t("inventory.partial") : data.rows.length ? "" : t("panel.noAgents");
      for (const { command, name } of data.rows) {
        const line = document.createElement("div");
        line.className = "company-row mono";
        const label = document.createElement("bdi");
        label.textContent = name;
        line.append(label, command);
        list.append(line);
      }
    } catch { if (current()) list.textContent = t("update.failed"); }
    finally { refresh.disabled = false; }
  };
  return host;
}
