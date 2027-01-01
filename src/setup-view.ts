/**
 * First-run setup screens (BRA-UI-11): permissions, provider key, ready. Plain DOM; every string goes in through
 * `textContent`. Status is glyph + word + colour (colour only touches the glyph). The permission rows come from the
 * host's real answers (see setup.ts); the key value goes only to the existing key vault and is cleared at once.
 */
import { firstJob, type JobCostAsker, type JobRequest } from "./first-job";
import { resolveOllamaHost } from "./local";
import { localModels, supportsLocalInventory } from "./local-models";
import type { MemoryAsk } from "./memory-ask";
import { runSourceEnabled } from "./run-attribution";
import { isRunCostConsentEnabled } from "./run-cost-consent";
import { checkModels } from "./model-fit";
import { toolCallResult } from "./tool-calls";
import { readStarterDemo, type DemoChoice, type starterSource } from "./starter-demo";
import type { KeyVault } from "./keyvault";
import {
  hasPermissions,
  isSetupEnabled, SETTINGS_PANE, computerReady, mapPermissions, markSetupDone, planSteps, readHostStatus, readMic, requestMic, summarize,
  type HostStatus, type MicReport, type PermId, type PermRow, type StepId, type Storage2, type SummaryTone,
} from "./setup";

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type Nav = {
  permissions?: { query(d: { name: string }): Promise<{ state: string }> };
  mediaDevices?: { getUserMedia(c: { audio: boolean }): Promise<{ getTracks(): Array<{ stop(): void }> }> };
};

export function pairingSteps(t: Translate): string {
  const rtl = globalThis.document?.documentElement?.dir === "rtl";
  return [t("settings.companionTitle"), t("pair.start"), t("pair.qr")].join(rtl ? " ← " : " → ");
}

export interface SetupDeps {
  t: Translate;
  invoke?: Invoke;
  vault: Pick<KeyVault, "list" | "add">;
  providers: readonly string[];
  nav?: Nav;
  storage?: Storage2;
  /** Focus containment for the modal (ui.ts `containDialog`). */
  contain?: (card: HTMLElement, dismiss: () => void) => () => void;
  onClose?: () => void;
  jobRequest?: JobRequest;
  /** MAL-02: asks for the exact cost limit before /jobs/start. Used only with the run-cost-consent flag on. */
  jobCost?: JobCostAsker;
  /** SOH-06: asks whether the started run may remember something. Null without its flag. */
  memoryAsk?: (run: { runId: string; companyId: string }) => MemoryAsk | null;
  onPairPhone?: () => void;
  onLocalChat?: (model?: string) => void;
  current?: () => boolean;
  demos?: () => ReturnType<typeof starterSource>;
}
export interface SetupUi { element: HTMLElement; ready: Promise<void>; cancelModels(): void; dispose(): void }

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
const GLYPH: Record<SummaryTone, string> = { done: "✓", wait: "○", err: "■" };
const stateTone = (s: PermRow["state"]): SummaryTone => (s === "granted" ? "done" : s === "notGranted" ? "err" : "wait");

export function mountSetup(deps: SetupDeps): SetupUi {
  const { t } = deps;
  const root = make("div", "setup-backdrop");
  const card = make("main", "setup-card");
  card.setAttribute("role", "dialog"); card.setAttribute("aria-modal", "true"); card.setAttribute("aria-label", t("setup.title"));
  root.append(card);

  let steps: StepId[] = ["ready"];
  let idx = 0;
  let host: HostStatus | null = null;
  let mic: MicReport = "unknown";
  let keyProvider: string | null | undefined;
  let refreshRevision = 0;
  let disposed = false;
  let demoStep: number | null = null;
  let screen = 0;
  const modelHost = resolveOllamaHost();
  const canCheck = () => {
    try {
      return !!deps.invoke && !!deps.onLocalChat &&
        supportsLocalInventory(modelHost) &&
        (deps.storage ?? globalThis.localStorage)?.getItem("bv.flags.localModels") === "1";
    } catch { return false; }
  };
  type Report = Awaited<ReturnType<typeof checkModels>> & { digests: Map<string, unknown> };
  let scan: { task: AbortController; result?: Report | null } | undefined;
  const cancelModels = () => {
    job?.cancel();
    endMemory();
    if (showJob) {
      showJob = false;
      if (!disposed) draw(true);
    }
    if (!scan) return;
    scan.task.abort();
    scan = undefined;
    if (!disposed) draw(true);
  };
  const localDemo = (() => {
    try { return (deps.storage ?? globalThis.localStorage)?.getItem("bv.flags.starterDemo") === "1" ? readStarterDemo() : null; }
    catch { return null; }
  })();
  const source = localDemo ? deps.demos?.() : undefined;
  let demo = localDemo;
  let choices: DemoChoice[] = [];
  let loading: AbortController | undefined;
  let unavailable = false;
  const leaveDemo = () => {
    loading?.abort();
    loading = undefined;
    choices = [];
    unavailable = false;
    demo = localDemo;
    demoStep = null;
  };
  let requestingPermission = false;
  let savingKey = false;
  let submittedProvider: string | undefined;
  let saveFailed = false;
  let keyFormRevision = 0;
  let note = "";
  const asked = new Set<PermId>();
  const later = new Set<PermId>();
  let release: (() => void) | undefined;

  const rows = (): PermRow[] => (host ? mapPermissions(host, mic, asked, later) : []);

  const close = () => {
    if (disposed) return;
    disposed = true; cancelModels(); leaveDemo(); release?.(); release = undefined;
    globalThis.removeEventListener?.("focus", onBack);
    globalThis.document?.removeEventListener?.("visibilitychange", onBack);
    root.remove(); deps.onClose?.();
  };

  const refreshStatus = async () => {
    if (disposed || scan || demoStep !== null) return;
    // Focus and visibility changes can trigger overlapping checks.
    const revision = ++refreshRevision;
    let report: HostStatus | null;
    try { report = readHostStatus(await deps.invoke?.("computer_status")); } catch { report = null; }
    if (disposed || revision !== refreshRevision) return;
    host = report;
    const nextMic = report?.supported ? await readMic(deps.nav) : "unknown";
    if (!disposed && revision === refreshRevision) mic = nextMic;
  };

  const stepper = () => {
    const nav = make("nav", "setup-steps");
    nav.setAttribute("aria-label", t("setup.stepsLabel"));
    steps.forEach((s, i) => {
      const k = i < idx ? "done" : i === idx ? "cur" : "";
      const item = make("span", `setup-step ${k}`.trim());
      if (k === "cur") item.setAttribute("aria-current", "step");
      item.append(make("span", "setup-glyph", k === "done" ? "✓" : k === "cur" ? "●" : "○"), make("span", undefined, `${i + 1} · ${t(`setup.step.${s}`)}`));
      nav.append(item);
    });
    return nav;
  };

  const btn = (label: string, cls: string, on: () => void, disabled = false) => {
    const b = make("button", `setup-btn ${cls}`.trim(), label);
    b.type = "button"; b.disabled = disabled;
    const owner = screen;
    b.addEventListener("click", () => {
      if (!disposed && owner === screen && !b.disabled) on();
    });
    return b;
  };

  const go = (to: number) => { idx = Math.max(0, Math.min(steps.length - 1, to)); note = ""; draw(true); };
  const next = () => go(idx + 1);

  // ── permissions ──
  const permRow = (r: PermRow) => {
    const row = make("div", "setup-row");
    const text = make("div", "setup-row-text");
    const tag = make("span", `setup-tag tone-${stateTone(r.state)}`);
    tag.append(make("span", "setup-glyph", GLYPH[stateTone(r.state)]), make("span", undefined, t(`setup.state.${r.state}`)));
    const title = make("b", undefined, t(`setup.perm.${r.id}`));
    if (r.state !== "needed") title.append(tag);
    text.append(title, make("span", "setup-row-desc", t(`setup.perm.${r.id}Why`)));
    // macOS applies a Screen Recording grant only after the app is opened again (existing catalogue note).
    if (r.id === "screen" && (r.state === "pending" || r.state === "notGranted")) text.append(make("span", "setup-row-desc", t("computer.restartNote")));
    const acts = make("div", "setup-row-acts");
    if (r.state === "needed") acts.append(btn(t("setup.later"), "ghost", () => { later.add(r.id); draw(); }));
    if (r.state === "needed" || r.state === "later") acts.append(btn(t("setup.allow"), "", () => void allow(r.id)));
    if (r.state === "notGranted" || r.state === "pending") acts.append(btn(t("setup.openSettings"), "primary", () => void openSettings(r.id)));
    row.append(text, acts);
    return row;
  };

  const allow = async (id: PermId) => {
    if (requestingPermission) return;
    requestingPermission = true; note = "";
    try {
      asked.add(id); later.delete(id);
      if (id === "microphone") { if (await requestMic(deps.nav)) mic = "granted"; }
      else { try { await deps.invoke?.("computer_request_access", { kind: id }); } catch { note = t("setup.err.request"); } }
      await refreshStatus();
    } finally {
      requestingPermission = false;
      if (!disposed && demoStep === null && steps[idx] !== "key") draw();
    }
  };
  const openSettings = async (id: PermId) => {
    try { await deps.invoke?.("computer_open_settings", { pane: SETTINGS_PANE[id] }); } catch { note = t("setup.err.settings"); }
    await recheck();
  };
  /** Re-read the real state (after System Settings, or when the user comes back to this window). */
  const recheck = async () => {
    if (disposed || scan || demoStep !== null || requestingPermission) return;
    await refreshStatus();
    // The key form has no permission status. Replacing it on focus would
    // discard the selection and any in-progress input.
    if (!disposed && demoStep === null && steps[idx] !== "key") draw();
  };
  const onBack = () => { if (!document.hidden) void recheck(); };

  const permissionsStep = () => {
    const r = rows();
    const granted = r.filter(x => x.state === "granted").length;
    const sub = granted > 0 && granted < r.length ? t("setup.perm.subSome", { n: granted }) : t("setup.perm.sub");
    const list = make("div", "setup-list");
    if (!host) list.append(make("p", "setup-row-desc", t("common.unknown")), btn(t("panel.retry"), "", () => void recheck()));
    for (const x of r) list.append(permRow(x));
    const foot = make("div", "setup-foot");
    foot.append(make("span", "setup-foot-note", computerReady(r) ? t("setup.perm.footReady") : t("setup.perm.footWait")));
    if (idx > 0) foot.append(btn(t("setup.back"), "ghost", () => go(idx - 1)));
    foot.append(btn(computerReady(r) ? t("setup.next") : t("setup.skipComputer"), "primary", next));
    return [make("h1", "setup-title", t("setup.perm.title")), make("p", "setup-sub", sub), list, foot];
  };

  // ── provider key ──
  const keyStep = () => {
    const revision = ++keyFormRevision;
    const sel = make("select", "setup-input");
    sel.setAttribute("aria-label", t("setup.key.provider"));
    for (const p of deps.providers) { const o = make("option", undefined, p); o.value = p; sel.append(o); }
    const secret = make("input", "setup-input mono");
    secret.type = "password"; secret.autocomplete = "off"; secret.placeholder = t("setup.key.placeholder");
    secret.setAttribute("aria-label", t("setup.key.secret"));
    if (submittedProvider) sel.value = submittedProvider;
    const err = make("p", "setup-err", savingKey ? t("panel.saving") : saveFailed ? t("setup.key.failed") : "");
    err.setAttribute("role", "status");
    const save = async () => {
      const value = secret.value.trim();
      if (!value || disposed || savingKey || revision !== keyFormRevision || steps[idx] !== "key") return;
      const provider = sel.value;
      submittedProvider = provider;
      secret.value = "";
      savingKey = true;
      saveFailed = false;
      err.textContent = t("panel.saving");
      proceed.textContent = t("setup.next");
      for (const control of controls) control.disabled = true;
      try {
        await deps.vault.add(provider, value);
        keyProvider = provider;
      } catch { saveFailed = true; }
      finally { savingKey = false; }
      if (disposed) return;
      // Leaving setup is always possible. A late write may update the summary
      // but must not advance a different step or a newly opened form.
      if (steps[idx] !== "key" || revision !== keyFormRevision) {
        if (steps[idx] !== "permissions") draw();
        return;
      }
      if (!saveFailed) { next(); return; }
      for (const control of controls) control.disabled = false;
      sel.value = provider;
      err.textContent = t("setup.key.failed");
      proceed.textContent = t("setup.key.later");
      secret.focus();
    };
    secret.addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter" && !e.isComposing) void save(); });
    const fields = make("div", "setup-fields");
    const f1 = make("label", "setup-field"); f1.append(make("span", "setup-label", t("setup.key.provider")), sel);
    const f2 = make("label", "setup-field"); f2.append(make("span", "setup-label", t("setup.key.secret")), secret);
    fields.append(f1, f2, make("p", "setup-privacy", t("setup.key.privacy")), err);
    const foot = make("div", "setup-foot");
    const proceed = btn(t(savingKey ? "setup.next" : "setup.key.later"), "ghost setup-foot-start", next);
    const actions = [proceed];
    if (idx > 0) actions.push(btn(t("setup.back"), "ghost", () => go(idx - 1)));
    const submit = btn(t("setup.key.save"), "primary", () => void save());
    actions.push(submit);
    const controls = [sel, secret, submit];
    for (const control of controls) control.disabled = savingKey;
    foot.append(...actions);
    return [make("h1", "setup-title", t("setup.key.title")), make("p", "setup-sub", t("setup.key.sub")), fields, foot];
  };

  async function browse(choice?: DemoChoice) {
    if (disposed || loading || !source) return;
    const task = new AbortController();
    loading = task;
    unavailable = false;
    demoStep = -1;
    draw(true);
    try {
      if (choice) {
        const result = await source.preview(choice, task.signal);
        if (loading !== task) return;
        demo = result;
        demoStep = 0;
      } else {
        const items = await source.list(task.signal);
        if (loading !== task) return;
        choices = items;
        unavailable = !items.length;
      }
    } catch { if (loading === task) unavailable = true; }
    finally {
      if (loading === task) { loading = undefined; draw(true); }
    }
  }

  const current = () => !disposed && (deps.current?.() ?? true);
  const checkInstalled = async () => {
    if (!current() || !canCheck() || scan) return;
    refreshRevision++;
    const task = new AbortController();
    scan = { task };
    const owned = () => scan?.task === task && current() && canCheck();
    draw(true);
    try {
      const { sizes, digests } = await localModels({ host: modelHost, signal: task.signal, current: owned });
      if (!owned()) return;
      const result = await checkModels(modelHost, sizes, () => deps.invoke!("model_free_bytes"), task.signal, owned);
      if (owned()) scan.result = { ...result, digests };
    } catch {
      if (owned()) scan.result = null;
    } finally {
      if (scan?.task === task) {
        if (owned()) draw(true);
        else cancelModels();
      }
    }
  };

  const openLocal = (model?: string) => {
    if (!current() || steps[idx] !== "ready" || (model && !canCheck())) return;
    markSetupDone(deps.storage);
    close();
    if (model) deps.onLocalChat?.(model);
    else deps.onLocalChat?.();
  };

  // Local drafts have no server run or observed payer. A saved provider
  // key in the setup summary is independent of the Ollama request.
  const localSource = () => !!deps.onLocalChat && supportsLocalInventory(modelHost) &&
    runSourceEnabled(deps.storage);

  function modelScreen(result?: Report | null) {
    const title = make("h1", "setup-title", t("models.manage"));
    const list = make("div", "setup-list setup-models");
    const back = btn(t("setup.back"), "ghost", cancelModels);
    if (localSource()) list.append(make("p", "setup-row-desc", t("setup.localSource")));
    if (result === undefined) list.append(make("p", "setup-sub", t("company.loading")));
    else if (!result) list.append(make("p", "setup-err", t("chat.localUnreachable", { host: modelHost })));
    else if (!result.rows.length) list.append(make("p", "setup-sub", t("models.empty")));
    else {
      const mib = (bytes?: number) => bytes === undefined ? "?" : Math.ceil(bytes / 2 ** 20);
      if (result.recommended) list.append(make("b", undefined, t("models.best", { model: result.recommended })));
      for (const row of result.rows) {
        const item = make("div", "setup-row-text");
        const fit = t(row.fit === "estimated" ? "setup.estimated" : "models.fit." + row.fit);
        const run = toolCallResult(row.model, result.digests.get(row.model));
        item.append(make("b", undefined, row.model), make("span", "setup-row-desc",
          [fit, t("models.tools." + row.tools), ...(run ? [t("models.toolCalls." + run)] : []), t("models.ram", { need: mib(row.requiredBytes), free: mib(result.freeBytes) })].join(" · ")));
        if (row.fit === "estimated") item.append(btn(t("setup.draft", { model: row.model }),
          row.model === result.recommended ? "primary" : "ghost", () => openLocal(row.model)));
        list.append(item);
      }
    }
    card.replaceChildren(title, make("p", "setup-sub", t("models.advisory")), back, list);
    title.tabIndex = -1;
    title.focus?.();
  }

  // ── ready ──
  let showJob = false;
  const jobEnabled = () => current() && isSetupEnabled(deps.storage) && runSourceEnabled(deps.storage);
  const job = deps.jobRequest && firstJob(deps.jobRequest, () => showJob && jobEnabled(), t,
    isRunCostConsentEnabled(deps.storage) ? deps.jobCost : undefined);

  let memory: MemoryAsk | null | undefined; // undefined: not asked for yet
  function endMemory() {
    if (memory) { memory.dispose(); card.classList.remove("has-question"); }
    memory = undefined;
  }

  function jobScreen() {
    if (!job) return;
    const started = job.started();
    if (started && memory === undefined) memory = deps.memoryAsk?.(started) ?? null;
    const title = make("h1", "setup-title", t("setup.jobTitle"));
    const list = make("div", "setup-list setup-models");
    const { lines, action, budget, failed, notice, auditFailed } = job.view();
    const captions = { plan: "setup.jobPlan", start: "setup.jobStart", refresh: "setup.jobRefresh", loading: "demo.loading" };
    if (budget) lines.push(t("setup.jobBudget", budget));
    if (notice) lines.push(notice);
    if (failed) lines.push(t("setup.jobUnavailable"));
    if (auditFailed) lines.push(t("setup.jobAudit"));
    list.setAttribute("role", "status");
    for (const line of lines) list.append(make("p", "setup-row-desc", line));
    const back = btn(t("setup.back"), "ghost", cancelModels);
    const foot = make("div", "setup-foot");
    foot.append(back);
    if (action) {
      const submit = btn(t(captions[action]), "primary", () => {
        if (!jobEnabled()) return;
        void job.advance(action, () => draw(true));
      }, action === "loading");
      submit.addEventListener("click", e => {
        if (!e.isTrusted) e.stopImmediatePropagation();
      }, true);
      foot.append(submit);
    }
    if (memory) card.classList.add("has-question"); // the card then stands at the top: what comes under its buttons moves none
    card.replaceChildren(title, list, foot, ...(memory ? [memory.element] : []));
    title.tabIndex = -1;
    title.focus?.();
  }

  const readyStep = () => {
    const list = make("div", "setup-list");
    const sum = summarize({ supported: host?.supported ?? null, noPermissions: host?.noPermissions, rows: rows(), keyProvider }, t);
    for (const s of sum) {
      if (s.id === "key" && (savingKey || saveFailed)) {
        list.append(make("p", "setup-row-desc", t(savingKey ? "panel.saving" : "setup.key.failed")));
        if (saveFailed) list.append(btn(t("setup.fix"), "", () => go(steps.indexOf("key"))));
        continue;
      }
      const row = make("div", "setup-row");
      const text = make("div", "setup-row-text");
      const tag = make("span", `setup-tag tone-${s.tone}`);
      tag.append(make("span", "setup-glyph", GLYPH[s.tone]));
      text.append(make("b", undefined, t(`setup.step.${s.id}`)), make("span", "setup-row-desc", s.text));
      row.append(tag, text);
      const at = steps.indexOf(s.id);
      const retry = s.id === "permissions" && !host && !!deps.invoke;
      if (retry || (at >= 0 && s.tone !== "done")) {
        const acts = make("span", "setup-row-acts");
        acts.append(retry ? btn(t("panel.retry"), "", () => void recheck()) : btn(t("setup.fix"), "", () => go(at)));
        row.append(acts);
      }
      list.append(row);
    }
    const foot = make("div", "setup-foot");
    if (hasPermissions(host) && !computerReady(rows())) foot.append(make("span", "setup-foot-note", t("setup.perm.footWait")));
    if (idx > 0) foot.append(btn(t("setup.back"), "ghost", () => go(idx - 1)));
    const showCheck = canCheck() && !savingKey && !requestingPermission;
    const showSource = localSource();
    const pair = deps.onPairPhone;
    const showPair = pair && !savingKey && !requestingPermission;
    if (showCheck || showSource || showPair) list.className += " setup-models";
    if (showPair) {
      list.append(
        make("p", "setup-row-desc", pairingSteps(t)),
        btn(t("setup.finish") + " · " + t("settings.page.companion"), "ghost", () => {
          if (!current()) return;
          markSetupDone(deps.storage);
          close();
          pair();
        }),
      );
    }
    if (job && jobEnabled() && !savingKey && !requestingPermission) {
      list.className += " setup-models";
      list.append(btn(t("setup.jobTitle"), "ghost", () => {
        if (!jobEnabled()) return;
        showJob = true;
        draw(true);
      }));
    }
    if (showSource) list.append(make("p", "setup-row-desc", t("setup.localSource")));
    if (showCheck) {
      list.append(btn(t("models.check") + " · Ollama", "ghost", () => void checkInstalled()));
    }
    if (demo && !savingKey && !requestingPermission) list.append(btn(t("demo.open"), "ghost", () => {
      refreshRevision++;
      if (source) { void browse(); return; }
      demoStep = 0;
      draw(true);
    }));
    if (deps.onLocalChat) foot.append(btn(t("setup.localChat"), "ghost", () => openLocal()));
    foot.append(btn(t("setup.finish"), "primary", () => { markSetupDone(deps.storage); close(); }));
    return [make("h1", "setup-title", t("setup.ready.title")), make("p", "setup-sub", t("setup.ready.sub")), list, foot];
  };

  function draw(focus = false) {
    if (disposed) return;
    screen++;
    if (showJob && jobEnabled()) return jobScreen();
    if (showJob) { showJob = false; job?.cancel(); endMemory(); }
    if (scan) return modelScreen(scan.result);
    if (demo && demoStep !== null) {
      if (demoStep === -1) {
        const title = make("h1", "setup-title", t("demo.open"));
        const list = make("div", "setup-list demo-choices");
        if (loading) list.append(make("p", "setup-sub", t("demo.loading")));
        else {
          if (unavailable) list.append(make("p", "setup-err", t("demo.unavailable")));
          for (const choice of choices) list.append(btn(t("demo.catalog") + " · " + choice.name, "ghost", () => void browse(choice)));
          list.append(btn(t("demo.local"), "ghost", () => { demo = localDemo; demoStep = 0; draw(true); }));
        }
        card.replaceChildren(title, make("p", "setup-sub", t("demo.catalogNote")), list,
          btn(t("demo.exit"), "ghost", () => { leaveDemo(); draw(true); }));
        title.tabIndex = -1;
        title.focus?.();
        return;
      }
      const { company, sampleRun } = demo;
      const at = demoStep;
      const step = sampleRun.steps[at];
      const agent = company.agents.find(a => a.role === step.agentRole)!;
      const title = make("h1", "setup-title", t(demo === localDemo ? "demo.local" : "demo.catalog") + " · " + company.name);
      const row = make("div", "setup-row-text demo-preview");
      row.append(make("b", undefined, String(at + 1) + " / " + sampleRun.steps.length + " · " + agent.name + " · " + step.name),
        make("p", undefined, step.output));
      const foot = make("div", "setup-foot");
      const move = (index: number | null) => { if (index === null) leaveDemo(); else demoStep = index; draw(true); };
      foot.append(btn(t("demo.exit"), "ghost setup-foot-start", () => move(null)));
      if (choices.length) foot.append(btn(t("demo.open"), "ghost", () => {
        demo = localDemo; unavailable = false; move(-1);
      }));
      if (at > 0) foot.append(btn(t("setup.back"), "ghost", () => move(at - 1)));
      const last = at + 1 === sampleRun.steps.length;
      foot.append(btn(t(last ? "demo.replay" : "setup.next"), "primary", () => move(last ? 0 : at + 1)));
      card.replaceChildren(title, make("p", "setup-sub", t(demo === localDemo ? "demo.note" : "demo.catalogNote")),
        make("b", undefined, sampleRun.name), make("p", "setup-row-desc", sampleRun.brief), row, foot);
      title.tabIndex = -1;
      title.focus?.();
      return;
    }
    // A first unreadable report omits permissions. Reconcile a later
    // explicit answer without moving the user or changing the key step.
    if (host && hasPermissions(host) !== steps.includes("permissions")) {
      const current = steps[idx];
      steps = planSteps({ supported: hasPermissions(host), hasKey: !steps.includes("key") });
      idx = Math.max(0, steps.indexOf(current));
    }
    const id = steps[idx];
    const body = id === "permissions" ? permissionsStep() : id === "key" ? keyStep() : readyStep();
    const live = make("p", "setup-err", id === "permissions" ? note : "");
    live.setAttribute("role", "status");
    card.replaceChildren(stepper(), ...body, live);
    if (focus) {
      const title = body[0] as HTMLElement;
      title.tabIndex = -1;
      title.focus?.();
    }
  }

  const ready = (async () => {
    await refreshStatus();
    try {
      const entries = await deps.vault.list();
      keyProvider = entries.length ? deps.providers.find(p => entries.some(e => e?.provider === p)) : null;
    } catch { keyProvider = undefined; }
    if (disposed) return;
    steps = planSteps({ supported: hasPermissions(host), hasKey: !!keyProvider });
    idx = 0;
    draw(true);
    globalThis.addEventListener?.("focus", onBack);
    globalThis.document?.addEventListener?.("visibilitychange", onBack);
    if (deps.contain) release = deps.contain(card, () => {
      if (scan || showJob) cancelModels();
      else if (demoStep !== null) { leaveDemo(); draw(true); }
    });
  })();
  return { element: root, ready, cancelModels, dispose: close };
}
