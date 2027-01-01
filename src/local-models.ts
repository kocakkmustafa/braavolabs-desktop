import { checkModels } from "./model-fit";
import type { Translator } from "./i18n";
import { toolCallResult } from "./tool-calls";
import { DEFAULT_OLLAMA_HOST, resolveOllamaHost } from "./local";
import { boundedJson, withinRequestBudget } from "./request-budget";

type Transport = (url: string, init: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
type Options = { signal: AbortSignal; host: string; current?: () => boolean; fetchImpl?: Transport };

export function supportsLocalInventory(host: string): boolean {
  return host === DEFAULT_OLLAMA_HOST || host === "http://127.0.0.1:11434";
}

export function validLocalTag(name: string): boolean {
  return name.length <= 128 && /^[a-z0-9][a-z0-9_-]*([.][a-z0-9_-]+)*:[a-z0-9][a-z0-9_-]*([.][a-z0-9_-]+)*$/.test(name)
    && !/(^|[-:_.])cloud($|[-:_.])/.test(name);
}

// Only the local Ollama library. Do not accept registry URLs, credentials,
// redirects, or a remote build override for a disk-changing operation.
export async function localModels(o: Options, pull?: string): Promise<{ names: string[]; installed: Set<string>; sizes: Map<string, unknown>; digests: Map<string, unknown> }> {
  if (!supportsLocalInventory(o.host)) throw Error("Unsupported host");
  if (pull !== undefined && !validLocalTag(pull)) throw Error("Invalid model tag");
  return withinRequestBudget(async signal => {
    const request = async (path: string, init: RequestInit = {}) => {
      signal.throwIfAborted();
      if (o.current && !o.current()) throw Error("Session changed");
      const res = await (o.fetchImpl ?? fetch)(o.host + path, {
        ...init, signal, redirect: "error", credentials: "omit", cache: "no-store",
      });
      if (!res.ok) throw Error("Model request failed");
      const data = await boundedJson(res, signal);
      if (!data || data.error != null) throw Error("Invalid model response");
      return data;
    };
    if (pull !== undefined) {
      const result = await request("/api/pull", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: pull, stream: false }),
      });
      if (result.status !== "success") throw Error("Incomplete download");
    }
    const tags = await request("/api/tags");
    if (!Array.isArray(tags.models)) throw Error("Missing model list");
    const names: string[] = tags.models.flatMap((row: { name?: unknown; remote_host?: unknown; remote_model?: unknown } | null) =>
      typeof row?.name === "string" && !row.remote_host && !row.remote_model && validLocalTag(row.name) ? [row.name] : []);
    if (pull && !names.includes(pull)) throw Error("Model not installed");
    const installed = new Set<string>();
    for (const row of tags.models) {
      if (typeof row?.name === "string") installed.add(row.name.toLowerCase());
    }
    const local = new Set(names);
    const sizes = new Map<string, unknown>();
    const digests = new Map<string, unknown>();
    for (const row of tags.models) {
      if (!local.has(row?.name)) continue;
      // Two entries under one name: neither size nor digest can be told apart.
      digests.set(row.name, sizes.has(row.name) ? undefined : row.digest);
      sizes.set(row.name, sizes.has(row.name) ? undefined : row.size);
    }
    return { names: [...local], installed, sizes, digests };
  }, { signal: o.signal, timeoutMs: pull ? 1_800_000 : 10_000 });
}

export function mountLocalModels(t: Translator, input: HTMLInputElement, current: () => boolean, fetchImpl?: Transport, memory?: () => Promise<unknown>) {
  const host = resolveOllamaHost();
  try { if (localStorage.getItem("bv.flags.localModels") !== "1") return null; }
  catch { return null; }
  if (!supportsLocalInventory(host)) return null;

  const root = document.createElement("div");
  root.className = "compare-controls";
  root.style.display = "none";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const button = (label: string, click: () => void) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "set-btn"; b.textContent = label;
    b.addEventListener("click", click);
    return b;
  };
  let active: AbortController | undefined;
  let revision = 0;
  let assessment: AbortController | undefined;
  const reset = () => {
    assessment?.abort(); assessment = undefined;
    revision++;
    active?.abort(); active = undefined;
    root.replaceChildren(open);
  };
  const open = button(t("models.manage"), () => void load());
  const load = async (pull?: string) => {
    if (active || !current()) return;
    assessment?.abort(); assessment = undefined;
    const operation = active = new AbortController();
    const id = ++revision;
    const owned = () => revision === id && current() && !operation.signal.aborted;
    status.textContent = t("company.loading");
    root.replaceChildren(status, button(t("panel.cancel"), () => {
      if (!owned()) return;
      reset();
      if (pull) { status.textContent = t("models.unknown"); root.append(status); }
    }));
    try {
      const { names, installed, sizes, digests } = await localModels({ host, signal: operation.signal, current: owned, fetchImpl }, pull);
      if (!owned()) return;
      const select = document.createElement("select");
      select.className = "company-input";
      select.setAttribute("aria-label", t("models.manage"));
      for (const name of ["", ...names]) {
        const opt = document.createElement("option");
        opt.value = name; opt.textContent = name || t("models.choose"); select.append(opt);
      }
      select.addEventListener("change", () => {
        if (owned() && names.includes(select.value)) { input.value = select.value; reset(); input.focus(); }
      });
      const tag = document.createElement("input");
      tag.className = "company-input"; tag.dir = "ltr"; tag.placeholder = "name:tag";
      tag.setAttribute("aria-label", t("models.tag"));
      const download = button(t("update.download"), () => {
        if (owned() && validLocalTag(tag.value) && !installed.has(tag.value)) void load(tag.value);
      });
      download.disabled = true;
      tag.addEventListener("input", () => { download.disabled = !validLocalTag(tag.value) || installed.has(tag.value); });
      status.textContent = (pull ? t("models.installed", { model: pull }) + " " : names.length ? "" : t("models.empty") + " ") + t("models.notice");
      const check = button(t("models.check"), async () => {
        if (!owned() || assessment || !memory) return;
        const task = assessment = new AbortController();
        check.disabled = true;
        check.textContent = t("company.loading");
        try {
          const result = await checkModels(host, sizes, memory, task.signal, owned, fetchImpl);
          if (!owned() || task.signal.aborted) return;
          result.rows.forEach((row, i) => {
            const option = select.children[i + 1];
            const mib = (bytes?: number) => bytes === undefined ? "?" : Math.ceil(bytes / 2 ** 20);
            const amount = " · " + t("models.ram", { need: mib(row.requiredBytes), free: mib(result.freeBytes) });
            const run = toolCallResult(row.model, digests.get(row.model));
            option.textContent = [row.model, t("models.fit." + row.fit) + amount, t("models.tools." + row.tools),
              ...(run ? [t("models.toolCalls." + run)] : [])].join(" · ");
          });
          status.textContent = (result.recommended ? t("models.best", { model: result.recommended }) + " " : "") +
            t("models.advisory") + " " + t("models.notice");
        } catch { /* cancelled by Stop, navigation, selection or a new download */ }
        finally {
          if (assessment === task) assessment = undefined;
          check.disabled = false;
          check.textContent = t("models.check");
        }
      });
      root.replaceChildren(status, ...(names.length ? [select, ...(memory ? [check] : [])] : []), tag, download,
        button(t("kill.closeBtn"), () => { if (owned()) reset(); }));
    } catch {
      if (!owned()) return;
      status.textContent = pull ? t("models.unknown") : t("chat.localUnreachable", { host });
      root.replaceChildren(status, open);
    } finally { if (active === operation) active = undefined; }
  };
  reset();
  return { element: root, reset, show(visible: boolean) {
    if (!visible) reset();
    root.style.display = visible ? "flex" : "none";
  } };
}
