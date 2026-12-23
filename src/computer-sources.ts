// BIL-11: the programs outside this app that the user lets ask for computer control. Adding one makes
// a key that is shown once; native keeps only its digest. Hidden without the external computer flag;
// only the native build switch protects.
import type { Translator } from "./i18n";

export interface OutsideProgram { id: string; kind: string; label: string }
/** Names, not words: the native dialog writes them the same way in every language. */
const KINDS = [["sdk", "SDK"], ["mcp", "MCP"], ["relay", "Relay"]] as const;
const kindName = (kind: string) => KINDS.find(([k]) => k === kind)?.[1] ?? kind;
const text = (v: unknown): v is string => typeof v === "string";

export function outsidePrograms(raw: unknown): OutsideProgram[] {
  if (!Array.isArray(raw)) throw new Error("unreadable list");
  return raw.flatMap((r: Record<string, unknown> | null) => (r && text(r.id) && text(r.kind) && text(r.label) ? [{ id: r.id, kind: r.kind, label: r.label }] : []));
}

export interface SourcesDeps {
  t: Translator;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  copy?: (value: string) => Promise<void>;
  /** The list also offers the steps the phone approves. */
  steps: boolean;
}

export function createSourcesPanel(deps: SourcesDeps) {
  const { t, invoke } = deps;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, content?: string) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (content !== undefined) n.textContent = content;
    return n;
  };
  const button = (label: string, act: () => void, cls = "set-btn") => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", act);
    return b;
  };
  let programs: OutsideProgram[] | undefined;
  let working = false;
  let disposed = false;

  const root = el("div", "cc-outside");
  const list = el("div", "cc-outside-list");
  const secret = el("div", "cc-outside-key");
  const state = el("p", "cp-hint", t("computer.outside.closed")); state.setAttribute("role", "status");
  const status = el("p", "cp-sub"); status.setAttribute("role", "status");
  const say = (content: string, error = false) => { status.textContent = content; status.className = error ? "cp-error" : "cp-sub"; };

  const kind = el("select", "company-input");
  kind.setAttribute("aria-label", t("computer.outside.kind"));
  for (const [value, name] of KINDS) { const o = el("option", "", name); o.value = value; kind.append(o); }
  const name = el("input", "company-input");
  name.type = "text"; name.maxLength = 48; name.autocomplete = "off"; name.spellcheck = false;
  name.setAttribute("aria-label", t("computer.outside.name"));
  name.placeholder = t("computer.outside.name");
  const add = button(t("computer.outside.add"), () => void addProgram());
  name.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); void addProgram(); } });

  const why = (e: unknown) => {
    const message = String(e instanceof Error ? e.message : e);
    return t(`computer.outside.${/invalid name/.test(message) ? "badName" : /name in use/.test(message) ? "inUse" : /too many/.test(message) ? "full" : "listFailed"}`);
  };

  function render() {
    add.disabled = kind.disabled = name.disabled = working || programs === undefined;
    if (!programs) { list.replaceChildren(); return; }
    list.replaceChildren(...(programs.length ? programs.map(p => {
      const row = el("div", "cp-row-between");
      const who = el("bdi", "company-name", `${kindName(p.kind)} · ${p.label}`);
      const remove = button(t("computer.outside.remove"), () => void removeProgram(p), "set-btn cc-delete");
      remove.setAttribute("aria-label", t("computer.outside.removeNamed", { name: p.label }));
      remove.disabled = working;
      row.append(who, remove);
      return row;
    }) : [el("p", "cp-hint", t("computer.outside.none"))]));
  }

  const hideKey = () => secret.replaceChildren();
  function showKey(p: OutsideProgram, token: string, socket: string) {
    const field = (label: string, value: string) => {
      const box = el("div", "cc-exact mono", value); box.dir = "ltr";
      const copied = button(t("computer.outside.copy"), () => {
        void (deps.copy ?? (v => navigator.clipboard.writeText(v)))(value).then(() => { if (!disposed) say(t("computer.outside.copied")); }, () => undefined);
      });
      copied.setAttribute("aria-label", `${t("computer.outside.copy")}: ${label}`);
      return [el("div", "cp-hint", label), box, copied];
    };
    secret.replaceChildren(
      el("p", "cp-sub", t("computer.outside.keyNote", { name: p.label })),
      ...field(t("computer.outside.key"), token), ...field(t("computer.outside.socket"), socket),
      button(t("computer.outside.hide"), hideKey),
    );
  }

  async function work(act: () => Promise<void>): Promise<void> {
    if (disposed || working) return;
    working = true;
    say("");
    render();
    let failure: unknown;
    try { await act(); } catch (e) { failure = e; }
    working = false;
    if (disposed) return;
    render();
    if (failure !== undefined) say(why(failure), true);
  }
  const read = async () => { programs = outsidePrograms(await invoke("computer_external_sources")); };
  const refresh = () => work(async () => { programs = undefined; await read(); });
  async function addProgram(): Promise<void> {
    if (!programs) return;
    const label = name.value.trim();
    if (!label) { say(t("computer.outside.badName"), true); return; }
    await work(async () => {
      hideKey();
      const out = (await invoke("computer_external_add", { kind: kind.value, label })) as { source: OutsideProgram; token: string; socket: string };
      if (disposed) return;
      name.value = "";
      programs = [...(programs ?? []), out.source];
      showKey(out.source, out.token, out.socket);
    });
  }
  const removeProgram = (p: OutsideProgram) => work(async () => {
    await invoke("computer_external_remove", { id: p.id });
    hideKey();
    programs = programs?.filter(x => x.id !== p.id);
  });

  const form = el("div", "cp-inline");
  form.append(kind, name, add);
  root.append(el("div", "rail-section-label", t("computer.outside.title")), el("p", "cp-hint", t("computer.outside.note")));
  if (deps.steps) root.append(el("p", "cp-hint", t("computer.outside.steps")));
  root.append(state, list, form, secret, status);
  render();
  return {
    element: root,
    refresh,
    listening: (now: "open" | "closed" | "failed") => { state.textContent = t(`computer.outside.${now}`); state.className = now === "failed" ? "cp-error" : "cp-hint"; },
    dispose: () => { disposed = true; hideKey(); },
  };
}
