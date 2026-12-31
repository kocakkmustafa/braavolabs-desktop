// MAL-02: starts one of the user's own workflows after an explicit approval of its
// cost limit. Mounted only with the run-cost-consent flag on. Nothing is requested
// before the user asks for the list, and a start is never repeated on its own.
import { apiFetch, type RequestOpts } from "./client";
import { toCompanyViews, type CompanyView } from "./company";
import type { Config } from "./config";
import type { ActionDetail } from "./governance";
import type { Translator } from "./i18n";
import { openMemoryAsk, type MemoryAsk } from "./memory-ask";
import { isOfferExpired, parseRunBudget, startRunWithConsent, type Approval, type CostOffer, type StartOutcome } from "./run-cost-consent";
import { refusalText, type OfferNote } from "./run-cost-consent-ui";

const QUIET_MS = 1000;
/** The server's cap for lists without pages. */
const LIST_CAP = 100;
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface RunStartDeps {
  t: Translator;
  cfg: Config;
  save?: (c: Config) => void | Promise<void>;
  fetchImpl?: RequestOpts["fetchImpl"];
  /** Still the same signed-in session on this screen. */
  alive: () => boolean;
  /** Taken when an action begins; false from sign-out or "Stop everything" on, also after the stop has finished. */
  lease: () => () => boolean;
  /** The governance gate: consumes its one-time approval before it answers ok. */
  gate: (detail: ActionDetail, live: () => boolean) => Promise<{ ok: true } | { ok: false; reason: string }>;
  settle: (outcome: "success" | "error", detail: ActionDetail) => Promise<unknown>;
  ask: (offer: CostOffer, live: () => boolean, note: OfferNote) => Promise<Approval | null>;
  /** The company chosen elsewhere in the app, preselected here when it is in the list. */
  company?: () => string;
}

interface Workflow { id: string; name: string }

/** The company's workflows that have something to run; the server refuses one without steps. */
export function runnableWorkflows(raw: unknown, companyId: string): Workflow[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected list");
  return raw.filter(p => !!p && typeof p.id === "string" && p.id && p.companyId === companyId && Array.isArray(p.steps) && p.steps.length > 0)
    .map(p => ({ id: p.id, name: typeof p.name === "string" && p.name.trim() ? p.name : p.id }));
}

const canRun = (c: CompanyView) => !["PAUSED", "ARCHIVED"].includes(c.status.toUpperCase());

/** `id` only for a start the server named; everything else says whether anything may have started. */
export function outcomeText(o: StartOutcome, lapsed: boolean, t: Translator): { text: string; id?: string } {
  switch (o.status) {
    case "started": {
      const id = (o.run as { id?: unknown } | null)?.id;
      return typeof id === "string" && RUN_ID.test(id) ? { text: t("runStart.started"), id } : { text: t("runStart.unknown") };
    }
    case "declined": return { text: lapsed ? refusalText("expired", t) : t("runStart.declined") };
    case "refused": return { text: refusalText(o.reason, t) };
    case "reoffer":
    case "quote-failed": return { text: t("runStart.noQuote") };
    // Only a clear refusal means nothing started; no answer, a timeout or a server error does not.
    case "failed": return { text: o.httpStatus >= 400 && o.httpStatus < 500 && o.httpStatus !== 408
      ? t("runStart.refused", { status: o.httpStatus }) : t("runStart.unknown") };
  }
}

export function mountRunStart(d: RunStartDeps): HTMLElement {
  const { t } = d;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const get = (path: string) => apiFetch(path, { cfg: d.cfg, save: d.save, fetchImpl: d.fetchImpl });

  const root = el("section", "company-panel-host");
  root.setAttribute("aria-label", t("runStart.title"));
  const load = el("button", "set-btn", t("runStart.load")); load.type = "button";
  const company = el("select"); company.setAttribute("aria-label", t("panel.company"));
  const budget = el("input", "key-input"); budget.type = "text"; budget.inputMode = "decimal"; budget.autocomplete = "off";
  budget.placeholder = "USD"; budget.setAttribute("aria-label", t("runStart.budget"));
  const budgetLabel = el("div", "company-sub", t("runStart.budget"));
  const list = el("div");
  const cut = el("div", "company-sub", t("runStart.truncated"));
  const status = el("div", "company-sub"); status.setAttribute("role", "status");
  const form = el("div");
  form.append(company, budgetLabel, budget, list, cut);
  form.hidden = cut.hidden = true;
  root.append(el("div", "rail-section-label", t("runStart.title")), el("div", "company-sub", t("runStart.note")), load, form, status);

  let busy = false;
  /** A click already on its way (double click, held key) must not begin a second start. */
  let quietUntil = 0;
  let companiesCut = false;
  /** The audit record of the last start failed; shown beside its result, whichever arrives first. */
  let auditFailed = false;
  /** SOH-06: whether the run started last may remember something. */
  let memory: MemoryAsk | null = null;
  let buttons: HTMLButtonElement[] = [];

  function say(text: string, id?: string) {
    status.textContent = text;
    if (!id) return;
    const run = el("bdi", undefined, id); run.dir = "ltr";
    status.append(" ", run);
  }
  function sync() { for (const control of [load, company, budget, ...buttons]) control.disabled = busy; }

  /** One action at a time. Its text is shown while the session lives, also after a stop: a run may have started. */
  async function act(from: HTMLElement, task: (live: () => boolean) => Promise<{ text: string; id?: string }>, failed: string) {
    if (busy || Date.now() < quietUntil || !d.alive()) return;
    const live = d.lease();
    if (!live()) return;
    busy = true; auditFailed = false; sync(); say(t("runStart.working"));
    let result: { text: string; id?: string };
    try { result = await task(live); } catch { result = { text: failed }; }
    busy = false; quietUntil = Date.now() + QUIET_MS; sync();
    if (!d.alive()) { memory?.dispose(); form.hidden = true; list.replaceChildren(); say(""); return; }
    say(result.text, result.id);
    if (auditFailed) status.append(" ", t("setup.jobAudit"));
    // Disabling a control drops the keyboard focus; give it back unless the user moved on.
    if (!document.activeElement || document.activeElement === document.body) from.focus();
  }

  async function workflows(live: () => boolean) {
    list.replaceChildren(); buttons = []; cut.hidden = !companiesCut;
    const id = company.value;
    if (!id) return { text: t("runStart.nothing") };
    const raw = await get(`/pipelines?companyId=${encodeURIComponent(id)}`);
    if (!live()) return { text: "" };
    const rows = runnableWorkflows(raw, id);
    cut.hidden = !companiesCut && (raw as unknown[]).length < LIST_CAP;
    for (const row of rows) {
      const line = el("div", "company-row");
      const meta = el("div", "company-meta");
      const name = el("div", "company-name", row.name); name.dir = "auto";
      meta.append(name);
      const run = el("button", "set-btn", t("runStart.run")); run.type = "button";
      run.setAttribute("aria-label", t("runStart.runNamed", { name: row.name }));
      run.addEventListener("click", e => { if (e.isTrusted) start(row, run); });
      buttons.push(run);
      line.append(meta, run);
      list.append(line);
    }
    return { text: rows.length ? "" : t("runStart.nothing") };
  }

  function start(row: Workflow, button: HTMLButtonElement) {
    if (busy || Date.now() < quietUntil) return;
    const typed = budget.value.trim();
    const limit = typed ? parseRunBudget(typed) : undefined;
    if (limit === null) { say(t("runStart.budgetInvalid")); budget.focus(); return; }
    const companyId = company.value;
    void act(button, async live => {
      const result = await attempt(row, limit, live);
      if (result.id && d.alive()) askMemory(result.id, companyId);
      return result;
    }, t("runStart.declined"));
  }

  /** Asked at once, before an agent of the run wants to keep something. Null without its flag. */
  function askMemory(runId: string, companyId: string) {
    memory?.dispose();
    memory = openMemoryAsk({ t, cfg: d.cfg, save: d.save, fetchImpl: d.fetchImpl, runId, companyId, alive: d.alive, leave: () => load.focus() });
    if (memory) root.append(memory.element);
  }

  /** Each start request has its own gate and its own approval; only a changed offer leads to another round. */
  async function attempt(row: Workflow, limit: { maxUsd: number } | undefined, live: () => boolean): Promise<{ text: string; id?: string }> {
    let offer: CostOffer | undefined;
    for (;;) {
      const detail: ActionDetail = { summary: t("gov.kindServerDispatch", { mode: "pipelines/run", origin: "local" }) };
      const gate = await d.gate(detail, live);
      if (!gate.ok) return { text: `${t("runStart.declined")} ${gate.reason}` };
      let lapsed = false;
      let outcome: StartOutcome | undefined;
      const notice = offer && refusalText("stale", t);
      try {
        outcome = await startRunWithConsent({
          cfg: d.cfg, save: d.save, fetchImpl: d.fetchImpl, pipelineId: row.id, budget: limit, offer, current: live,
          ask: async (_view, shown) => {
            const approval = await d.ask(shown, live, { subject: t("runStart.subject", { name: row.name }), notice });
            lapsed = !approval && isOfferExpired(shown, Date.now());
            return approval;
          },
        });
      } finally {
        // An audit outage must neither hide a started run nor cause another start.
        const result = outcome?.status === "started" ? "success" as const : "error" as const;
        void Promise.resolve().then(() => d.settle(result, detail)).catch(() => {
          auditFailed = true;
          if (!busy && d.alive()) status.append(" ", t("setup.jobAudit"));
        });
      }
      if (outcome.status === "reoffer" && outcome.offer && live()) { offer = outcome.offer; continue; }
      // The server refused the last request, so nothing started even when the new offer cannot be shown.
      return outcomeText(outcome, lapsed, t);
    }
  }

  load.addEventListener("click", () => void act(load, async live => {
    const raw = await get("/companies");
    if (!live()) return { text: "" };
    if (!Array.isArray(raw)) throw new Error("Unexpected list");
    companiesCut = raw.length >= LIST_CAP;
    const keep = company.value || d.company?.() || "";
    const rows = toCompanyViews(raw).filter(canRun);
    company.replaceChildren(...rows.map(c => { const o = el("option", undefined, c.name); o.value = c.id; return o; }));
    company.value = rows.some(c => c.id === keep) ? keep : rows[0]?.id ?? "";
    form.hidden = !rows.length;
    load.textContent = t("scopeBudget.reload");
    return workflows(live);
  }, t("runStart.loadFailed")));
  company.addEventListener("change", () => { quietUntil = 0; void act(company, workflows, t("runStart.loadFailed")); });
  return root;
}
