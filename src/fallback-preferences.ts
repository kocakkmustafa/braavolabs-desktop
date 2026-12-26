import { apiFetch, captureSession, isCurrentSession, type RequestOpts } from "./client";

type Rank = { provider: string; fallbackOrder: number | null };
type Row = Rank & { isDefault: boolean };
const path = "/settings/ai-config";

export function parseRank(provider: string, value: string): Rank {
  if (!/^[A-Za-z0-9_]{1,40}$/.test(provider) ||
      (value !== "off" && (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647))) {
    throw new Error("Expected PROVIDER and a positive integer or off.");
  }
  return { provider: provider.toUpperCase(), fallbackOrder: value === "off" ? null : Number(value) };
}

export async function preferences(opts: Pick<RequestOpts, "cfg" | "save" | "fetchImpl" | "signal">, edit?: Rank): Promise<Row[]> {
  const owner = captureSession(opts.cfg);
  const check = () => {
    if (!isCurrentSession(opts.cfg, owner)) throw new Error("Session changed.");
  };
  const read = async (): Promise<Row[]> => {
    const data = await apiFetch(path + "/providers", opts);
    check();
    if (!Array.isArray(data?.providers)) throw new Error("Invalid provider list.");
    return data.providers.map(({ provider, isDefault, fallbackOrder }: Row) => {
      if (typeof provider !== "string" || !/^[A-Z0-9_]{1,40}$/.test(provider) ||
          typeof isDefault !== "boolean" || !(fallbackOrder === null || Number.isInteger(fallbackOrder))) {
        throw new Error("Invalid provider.");
      }
      return { provider, isDefault, fallbackOrder };
    });
  };
  const before = await read();
  if (!edit) return before;
  check();
  if (!before.some(r => !r.isDefault && r.provider === edit.provider)) throw new Error("Choose a listed backup.");
  const result = await apiFetch(path, { ...opts, method: "PUT", body: edit });
  check();
  const after = await read();
  if (result?.success !== true || result.provider !== edit.provider || result.fallbackOrder !== edit.fallbackOrder ||
      before.find(r => r.isDefault)?.provider !== after.find(r => r.isDefault)?.provider ||
      !after.some(r => !r.isDefault && r.provider === edit.provider && r.fallbackOrder === edit.fallbackOrder)) {
    throw new Error("Could not verify backup preference.");
  }
  return after;
}

import { getLocale, makeT } from "./i18n";

export function fallbackPanel(opts: Pick<RequestOpts, "cfg" | "save">, current: () => boolean) {
  const translate = makeT(getLocale());
  const t = (key: string, vars?: Record<string, string>) => translate(`keys.backup.${key}`, vars);
  const panel = document.createElement("section");
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.textContent = t("show");
  const list = document.createElement("div");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  panel.append(refresh, status, list);
  async function load(edit?: Rank) {
    if (!current() || refresh.disabled) return;
    refresh.disabled = true;
    list.replaceChildren();
    status.textContent = "…";
    try {
      const rows = await preferences(opts, edit);
      if (!current()) return;
      status.textContent = t(rows.length ? "hint" : "none");
      for (const row of rows) {
        const line = document.createElement("p");
        list.append(line);
        line.textContent = row.provider + " · ";
        if (row.isDefault) {
          line.append(t("default"));
          continue;
        }
        const input = document.createElement("input");
        input.type = "text";
        input.inputMode = "numeric";
        input.size = 8;
        input.placeholder = t("off");
        input.value = row.fallbackOrder?.toString() ?? "";
        input.setAttribute("aria-label", t("rank", { provider: row.provider }));
        const save = document.createElement("button");
        save.type = "button";
        save.textContent = t("save");
        save.onclick = () => {
          try { void load(parseRank(row.provider, input.value || "off")); }
          catch { status.textContent = t("invalid"); }
        };
        line.append(input, save);
      }
      if (edit) status.prepend(t("saved") + " ");
    } catch {
      if (current()) status.textContent = t("failed");
    } finally { refresh.disabled = false; }
  }
  refresh.onclick = () => void load();
  return panel;
}
