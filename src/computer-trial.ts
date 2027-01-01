// BIL-04: the user starts the app the agent is building, isolated and for at most 10 minutes, so that
// the agent can test it on the governed computer_* path. Hidden without bv.flags.appTrial, and only the
// native build switch protects. The app is chosen and confirmed natively: this page names neither.
import { settleWithin } from "./hard-stop";
import type { Translator } from "./i18n";

const ENDS = ["stopped", "time", "session", "closed", "frozen"] as const;
export interface TrialStatus {
  available: boolean;
  network: boolean;
  run: { name: string; bundleId: string; network: boolean; remainingSecs: number } | null;
  ended: (typeof ENDS)[number] | null;
}

export function trialStatus(raw: unknown): TrialStatus {
  const r = raw as Record<string, unknown> | null;
  const run = r?.run as Record<string, unknown> | null | undefined;
  const good = !!r && typeof r.available === "boolean" && typeof r.network === "boolean" && (r.ended === null || ENDS.includes(r.ended as never))
    && (run === null || (!!run && typeof run.name === "string" && typeof run.bundleId === "string" && typeof run.network === "boolean" && Number.isFinite(run.remainingSecs)));
  if (!good) throw new Error("unreadable trial status");
  return raw as TrialStatus;
}

export interface TrialDeps {
  t: Translator;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** The control session that may act now. A trial belongs to it. */
  control: () => string | undefined;
  /** A trial began or ended: the allowed apps changed with it. */
  after: () => void;
  /** This build can start a trial: known after the first answer. */
  onAvailable?: () => void;
  now?: () => number;
}
/** While an app runs. Native decides when it ends; this only shows it. */
export const TRIAL_POLL_MS = 1_000;
/** Native waits 5 s for the app to go. Nothing here waits longer than this for an answer. */
export const TRIAL_ANSWER_MS = 7_000;

export function createTrialScreen(deps: TrialDeps) {
  const { t, invoke } = deps;
  const now = deps.now ?? Date.now;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el("div", "cc-trial");
  root.hidden = true;
  const running = el("p", "cp-sub");
  const status = el("p", "cp-sub"); status.setAttribute("role", "status");
  const hint = el("p", "cp-hint", t("computer.trial.needSession"));
  const button = (key: string, act: () => void, cls = "set-btn") => {
    const b = el("button", cls, t(key));
    b.type = "button";
    b.addEventListener("click", act);
    return b;
  };
  const start = button("computer.trial.start", () => void begin());
  const stop = button("computer.trial.stop", () => void end(), "set-btn cc-stop");
  const network = el("input", ""); network.type = "checkbox";
  const label = el("label", "cp-row-between");
  label.append(el("span", "", t("computer.trial.network")), network);
  network.addEventListener("change", () => void setNetwork(network.checked));
  root.append(el("div", "rail-section-label", t("computer.trial.title")), el("p", "cp-hint", t("computer.trial.note")), running, start, stop, hint,
    label, el("p", "cp-hint", t("computer.trial.networkNote")), status);

  let state: TrialStatus | undefined;
  let working = false;
  let disposed = false;
  let ending = false; // "Stop the app" waits for nothing else that is on its way here
  let asked = 0;
  let reads = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const say = (text: string, error = false) => { status.textContent = text; status.className = error ? "cp-error" : "cp-sub"; };

  function render() {
    root.hidden = !state?.available;
    const run = state?.run;
    running.hidden = stop.hidden = !run;
    start.hidden = !!run;
    // Not announced every second: `status` says what began and what ended.
    if (run) running.textContent = t("computer.trial.running", { name: run.name, minutes: String(Math.floor(run.remainingSecs / 60)), seconds: String(Math.floor(run.remainingSecs % 60)).padStart(2, "0") });
    running.title = run?.bundleId ?? "";
    hint.hidden = !!run || !!deps.control();
    start.disabled = working || ending || !deps.control();
    stop.disabled = ending;
    network.disabled = working || ending;
    network.checked = !!state?.network;
  }

  async function read(): Promise<void> {
    clearTimeout(timer);
    const mine = ++asked;
    const answer = await settleWithin(invoke("app_trial_status").then(trialStatus), TRIAL_ANSWER_MS);
    if (disposed || mine !== asked) return; // a newer question is on its way
    if (!answer.ok) throw new Error("no trial status");
    const next = answer.value;
    const before = state;
    state = next;
    render();
    if (next.available && !before?.available) deps.onAvailable?.();
    // macOS names a new app a moment after its start.
    if (next.run && ++reads === 3) deps.after();
    if (before?.run && !next.run) {
      if (next.ended) say(t(`computer.trial.ended.${next.ended}`));
      deps.after();
    }
    if (next.run) schedule();
  }
  const schedule = () => { clearTimeout(timer); if (!disposed) timer = setTimeout(() => { if (working) schedule(); else void read().catch(schedule); }, TRIAL_POLL_MS); };

  const why = (e: unknown, starting: boolean) => {
    const message = String(e instanceof Error ? e.message : e);
    if (!starting) return t("computer.failed");
    return t(`computer.trial.${/session first|changed or expired/.test(message) ? "needSession" : /already open/.test(message) ? "open" : /Developer folder|symbolic link|hidden folders/.test(message) ? "place" : /cannot be controlled|driven only through/.test(message) ? "blocked" : "failed"}`);
  };
  async function work(act: () => Promise<void>, starting = false): Promise<void> {
    if (disposed || working || ending) return;
    const focused = document.activeElement;
    const held = focused === start;
    working = true;
    say("");
    render();
    let failure: unknown;
    try { await act(); } catch (e) { failure = e; }
    // What native says counts, also after a failure.
    await read().catch(e => { failure ??= e; });
    working = false;
    if (disposed) return;
    render();
    // The pressed button is gone or was switched off meanwhile: the keyboard goes on at its place.
    if (held) (state?.run ? stop : start).focus();
    if (failure !== undefined) say(why(failure, starting), true);
  }
  const begin = () => work(async () => {
    const controlId = deps.control();
    if (!controlId) return;
    const run = await invoke("app_trial_start", { controlId, ts: now() });
    if (!run || disposed) return;
    // Known from here on, so an app that closes before the next answer is still told about.
    state = trialStatus({ ...state, run, ended: null });
    reads = 0;
    deps.after();
  }, true);
  async function end(): Promise<void> {
    if (disposed || ending) return;
    const held = document.activeElement === stop;
    ending = true;
    say("");
    render();
    const out = await settleWithin(invoke("app_trial_stop"), TRIAL_ANSWER_MS);
    const known = await read().then(() => true, () => false);
    ending = false;
    if (disposed) return;
    render();
    if (held) (state?.run ? stop : start).focus();
    // False: it was told to end and is still there.
    if ((!out.ok || out.value === false) && (state?.run || !known)) say(t(!out.ok && out.reason === "error" ? "computer.failed" : "computer.trial.stillThere"), true);
    if (!known) schedule();
  }
  const setNetwork = (on: boolean) => work(async () => { await invoke("app_trial_network", { on, ts: now() }); });

  return {
    element: root,
    refresh: () => read().catch(() => undefined),
    available: () => !!state?.available,
    /** BIL-02: native started an app for a step of an agent, not for the button here. */
    opened: () => { reads = 0; return read().catch(schedule).then(() => { if (!disposed) deps.after(); }); },
    /** The control session changed. */
    update: () => { if (state && !disposed) render(); },
    dispose: () => { disposed = true; clearTimeout(timer); },
  };
}
