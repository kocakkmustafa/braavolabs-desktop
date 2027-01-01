// BIL-02: the start screen for steps that wait for this Mac. OFF with the computer effect flag.
// It lists what the server offers, starts one step when the user says so, and says honestly how it
// ended. It decides nothing: the claim, the phone's grant and every check are native.
// With looks (OFF, computer-look.ts) also what an agent asks to see. The first picture needs a start
// here; while native's own yes to it holds, the next ones of that app follow without a click.
import { refusalOf, type ClickPoint, type Refusal, type StepRef } from "./computer-dispatch";
import type { ExternalSource, ExternalStep, StepOutcome } from "./computer-external";
import { isNoPicture, LOOK_EVENT, lookNow, NO_PICTURE, SIGHT_ENDS, type SightEnd } from "./computer-look";
import { renderStepReview, tauriListen, type Listen, type StepReview } from "./computer-step-review";
import { isSight, waitingSteps, type WaitingStep } from "./computer-steps";
import { createEnrollCode } from "./enroll-code";
import type { Translator } from "./i18n";
import { untilStopped } from "./until-stopped";

/** `sent`: the input went out once, and nobody read back what the app made of it. */
export type StepResult = "applied" | "sent" | "denied" | "unconfirmed" | "stalled" | "failed";
export interface StepProgress {
  /** The phone approved: from here on Stop may come too late. */
  released?: () => void;
  refused?: (why: Refusal) => void;
  /** The phone was asked for exactly this. Returning means it is on the screen. */
  show?: (review: StepReview) => void;
  /** The phone is asked about this point; nothing is clicked by its yes. */
  point?: (at: ClickPoint) => void;
  /** The phone has the picture of that point. */
  picture?: () => void;
  /** The attempt ended before any input. */
  nothingSent?: (why: Refusal) => void;
}

export interface WorkScreenDeps {
  /** BIL-11: the question on this Mac that names an outside program. Rejects when the answer is no. */
  askHere?: (step: StepRef, source: ExternalSource, signal: AbortSignal) => Promise<void>;
  /** BIL-11: outside programs may start a step here, so there is a line that names them. */
  outside?: boolean;
  t: Translator;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  now: () => number;
  /** This computer's key signs nothing any more. */
  forgotten?: () => void;
  /** Name to show for an app the user allowed in the running session. Null = it cannot be used now. */
  appName: (bundleId: string) => string | null;
  /** BIL-07: from now on steps are done with the app in front. */
  inFront?: () => void;
  start: (bundleId: string, step: StepRef, signal: AbortSignal, progress: StepProgress) => Promise<StepResult>;
  /** An agent may ask to see an app. Without this nothing here asks for such steps. */
  look?: {
    /** The control session that may act now. */
    control: () => string | undefined;
    /** Native opened an app as a trial. */
    opened: () => void;
    listen?: Listen;
  };
}
/** How often the next picture is looked for while a yes holds. */
export const FOLLOW_MS = 2_000;
/** How long after a Stop native may still say how a look or an opening ended. */
export const LAST_WORD_MS = 1_000;
/** The yes that is followed. No authority: only where to look for the next step. */
interface Follow { control: string; app: string; missed?: boolean }

export function createWorkScreen(deps: WorkScreenDeps) {
  const { t, invoke, look } = deps;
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

  const root = el("div", "cc-work");
  const list = el("div", "cc-work-list");
  const status = el("p", "cp-sub"); status.setAttribute("role", "status");
  const reading = el("div", "cc-work-reading"); // what the phone was asked, only while a step runs
  const outside = el("p", "cp-hint"); outside.setAttribute("role", "status"); // who started it, when it was not the user
  let steps: WaitingStep[] | undefined;
  let running: AbortController | undefined;
  let working = false; // a list or a forget is on its way
  let disposed = false;
  let seeing: AbortController | undefined; // a look the user started; then it is `running` too
  let follow: Follow | undefined;
  let unsure = ""; // how a step ended that was not done: looks that go on by themselves do not wipe it off
  const beside = (text: string) => (unsure ? `${unsure} ${text}` : text);
  let looking: Promise<unknown> | undefined; // a look that follows is on its way
  let watched: string | null = null; // the app of the look that is on its way
  let round = 0; // something else began: a list asked for before is old
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heard: Promise<() => void> | undefined;
  const say = (content: string, error = false) => { status.textContent = content; status.className = error ? "cp-error" : "cp-sub"; };

  const check = button(t("computer.work.check"), () => void refresh());
  const cancel = button(t("computer.work.cancel"), () => stop(), "set-btn cc-stop");
  const forget = button(t("computer.work.forget"), () => void forgetKey(), "set-btn cc-delete");
  cancel.hidden = true;
  // BIL-07: a step that does not work in the background was not claimed, so the same one can start in front.
  let front: WaitingStep | undefined;
  const startable = (step: WaitingStep) => !disposed && !working && !running && !!step.app && deps.appName(step.app) !== null;
  const inFront = button(t("computer.work.inFront"), () => {
    if (!front || !startable(front)) return; // nothing is changed for a step that cannot start
    deps.inFront?.();
    void run(front);
  });
  const offerFront = (step?: WaitingStep) => { front = step; inFront.hidden = !step; inFront.disabled = !step || !startable(step); };
  offerFront();
  const code = createEnrollCode({ t, invoke, now: deps.now, connected: () => undefined }); // the user starts the step again

  function render() {
    check.disabled = forget.disabled = working || !!running;
    offerFront(front);
    list.replaceChildren(...(steps ?? []).map(step => {
      const row = el("div", "cc-perm");
      row.append(el("div", "company-name", step.step), el("p", "cp-hint", step.task));
      const name = step.app === null ? null : deps.appName(step.app);
      if (isSight(step) && step.app) {
        // The app that is to be opened runs nowhere yet, so it is in no list.
        const missing = !look?.control() ? t("computer.trial.needSession") : step.op === "picture" && name === null ? t("computer.look.trial") : "";
        row.append(el("p", "cp-hint", [t(`computer.work.${step.op}`, { app: name ?? step.app }), missing].filter(Boolean).join(" ")));
        const start = button(t("computer.work.start"), () => { if (list.contains(row)) void see(step, document.activeElement === start); });
        start.disabled = working || !!running || !!missing;
        row.append(start);
        return row;
      }
      const what = !step.app || !step.op ? t("computer.work.unsupported")
        : `${t(`computer.work.${step.op === "look" ? "click" : step.op}`, { app: name ?? step.app })}${name === null ? ` ${t("computer.work.allow")}` : ""}`;
      row.append(el("p", "cp-hint", what));
      const start = button(t("computer.work.start"), () => { if (list.contains(row)) void run(step); });
      start.disabled = working || !!running || name === null;
      row.append(start);
      return row;
    }));
  }

  const offers = async () => waitingSteps(await (look ? invoke("computer_executor_offers", { looks: true }) : invoke("computer_executor_offers")), !!look);

  async function refresh(): Promise<void> {
    if (disposed || working || running) return;
    working = true;
    round++;
    steps = undefined; // an old list never stays startable beside an error
    offerFront();
    unsure = "";
    say("");
    render();
    try {
      const found = await offers();
      if (disposed) return;
      steps = found;
      if (!found.length) say(t("computer.work.none"));
    } catch (e) {
      if (!disposed) say(t(`computer.work.${/no platform dispatch key|not available on this server/.test(String(e)) ? "off" : "unreachable"}`), true);
    } finally {
      working = false;
      if (!disposed) render();
    }
  }

  /** `source`: an outside program named this step. The user reads that here; the phone decides as always. */
  async function run(step: WaitingStep, source?: ExternalSource, gone?: AbortSignal): Promise<StepOutcome> {
    if (disposed || working || running || !step.app || !step.op || isSight(step) || deps.appName(step.app) === null || gone?.aborted) return { ok: false, sent: false, reason: "the step cannot start now" };
    const mine = new AbortController();
    running = mine;
    const turn = ++round;
    const app = deps.appName(step.app) ?? step.app;
    let why = "refused" as Refusal; // set by the callback below
    let untouched = false;
    let guessed = ""; // "not known", said before native had answered
    let asked = ""; // the point the phone is asked about
    let seen = false; // it has the picture; that can be known before the point is
    const leave = () => mine.abort();
    gone?.addEventListener("abort", leave, { once: true });
    cancel.hidden = false;
    outside.textContent = source ? t("computer.outside.step", { name: source.label }) : "";
    code.reset();
    offerFront();
    unsure = "";
    say(t("computer.work.waiting"));
    render();
    let result: StepResult = "failed";
    try {
      if (looking) await untilStopped(looking, mine.signal, undefined); // never two at once
      const chosen = { runId: step.runId, stepId: step.stepId, app: step.app, op: step.op, step: step.step };
      // The phone cannot say that a program from outside asks: this Mac asks first, natively, and names it.
      const no = (e: unknown) => { why = refusalOf(e); return false; };
      const allowed = !mine.signal.aborted && (!source || !!deps.askHere && await untilStopped(deps.askHere(chosen, source, mine.signal), mine.signal, undefined).then(() => !mine.signal.aborted, no));
      if (!allowed) result = "denied";
      else result = await deps.start(step.app, { ...chosen, ...(source ? { externalSource: source } : {}) }, mine.signal, {
        released: () => { if (!disposed) { cancel.hidden = true; say(t("computer.work.running")); } },
        refused: (reason) => { why = reason; },
        nothingSent: (reason) => {
          untouched = true; why = reason;
          // A turn that was ended here does not wait for native. When native then says that it sent
          // nothing, that is known after all, as long as nothing else was said meanwhile.
          if (disposed || !guessed || turn !== round || status.textContent !== guessed) return;
          say(t(`computer.work.${why}`, { app }), true);
          unsure = status.textContent;
        },
        point: ({ x, y }) => {
          if (disposed || running !== mine) return;
          asked = t("computer.work.point", { app, x: String(x), y: String(y) });
          say(`${asked} ${t(seen ? "computer.work.pictureShown" : "computer.work.pictureWaiting")}`);
        },
        picture: () => { seen = true; if (!disposed && running === mine && asked) say(`${asked} ${t("computer.work.pictureShown")}`); },
        show: (review) => {
          if (disposed || running !== mine) throw new Error("no screen");
          reading.replaceChildren(renderStepReview(t, review));
        },
      });
    } catch { /* nobody can say how far it came */ }
    running = undefined;
    gone?.removeEventListener("abort", leave);
    outside.textContent = "";
    reading.replaceChildren(); // it may be private
    const none = result === "stalled" || (result === "denied" && why !== "unknown") || (result === "unconfirmed" && untouched);
    const went = result === "applied" || result === "sent";
    const ended: StepOutcome = went ? { ok: true } : { ok: false, sent: !none, reason: none ? `the step was not done: ${result === "stalled" ? "expired" : result === "denied" && mine.signal.aborted ? "stopped" : why}` : "it is not known whether the step ran" };
    steps = steps?.filter(s => s !== step); // never start the same offer twice from one list
    if (disposed) return ended;
    cancel.hidden = !follow;
    render();
    // Only an answer that says so is a success or a refusal. Everything else is unknown.
    if (result === "applied") say(t("computer.work.done"));
    else if (result === "sent") say(t("computer.work.sent", { app }));
    else if (result === "denied") say(t(`computer.work.${mine.signal.aborted && why !== "unknown" ? "stopped" : why}`, { app }), true);
    else if (result === "stalled") say(t("computer.work.expired"), true); // never handed to native
    else if (result === "unconfirmed" && untouched) say(t(`computer.work.${why}`, { app }), true);
    else {
      say(t("computer.work.unknown", { app }), true);
      guessed = status.textContent ?? "";
    }
    if (!went) unsure = status.textContent ?? "";
    if (none && why === "code") code.ask();
    if (result === "denied" && why === "notBehind" && !mine.signal.aborted && deps.inFront) offerFront(step);
    return ended;
  }

  /** One look or one opening, natively: how it ended, or why it was refused. */
  async function ask(step: WaitingStep, controlId: string, following: boolean, wanted: () => boolean): Promise<SightEnd | Refusal> {
    // Only for the number on this screen: native counts itself.
    heard ??= (look?.listen ?? tauriListen)(LOOK_EVENT, ({ payload }) => {
      const now = lookNow(payload);
      if (disposed || !now || now.app !== watched || running !== seeing || seeing?.signal.aborted) return;
      const at = t("computer.look.looking", { used: String(now.used), of: String(now.of) });
      say(seeing ? at : beside(at), !seeing && !!unsure);
    }).catch(() => () => undefined);
    await heard;
    if (disposed || !wanted()) return "stopped";
    watched = step.app;
    try {
      const end = await invoke("computer_executor_see", { controlId, step: { runId: step.runId, stepId: step.stepId, app: step.app, op: step.op, step: step.step }, follow: following });
      return SIGHT_ENDS.find(e => e === end) ?? "unknown";
    } catch (e) {
      return refusalOf(e);
    } finally { if (watched === step.app) watched = null; }
  }

  /** "Nothing was done" is said only where that is certain. */
  function ending(end: SightEnd | Refusal, open: boolean, app: string): string {
    if (isNoPicture(end)) return t(open ? "computer.look.notOpened" : `computer.look.${NO_PICTURE[end]}`, { app });
    switch (end) {
      case "picture": return t("computer.look.sent", { app });
      case "opened": return t("computer.look.opened", { app });
      case "declined": return t(open ? "computer.look.openDeclined" : "computer.look.declined", { app });
      case "not_shown": return t(open ? "computer.look.notOpened" : "computer.look.notShown", { app });
      case "stopped": return t(open ? "computer.look.openStopped" : "computer.look.stopped", { app });
      case "off": case "busy": case "gone": case "code": case "needsYes": case "notTaken": return t(`computer.work.${end}`, { app });
      default: return t(open ? "computer.work.unknown" : "computer.look.unknown", { app });
    }
  }

  const stopNative = () => { void invoke("computer_executor_stop").catch(() => undefined); };
  function unfollow() { follow = undefined; clearTimeout(timer); }
  /** The looks ended. While another step runs, that step's words stay. */
  function leave(why: string) {
    unfollow();
    if (running) return;
    const held = document.activeElement === cancel;
    cancel.hidden = true;
    say(beside(why), true);
    render();
    if (held) check.focus();
  }
  /** Whatever runs here, and the looks. */
  function stop() {
    const followed = !!follow;
    unfollow();
    running?.abort();
    if (!followed) return;
    stopNative();
    if (!disposed) leave(t("computer.look.stopped"));
  }

  /** The user started a look or an opening. An outside program never gets here. */
  async function see(step: WaitingStep, held: boolean): Promise<void> {
    const control = look?.control();
    if (!look || !control || disposed || working || running || !step.app || (step.op === "picture" && deps.appName(step.app) === null)) return;
    const open = step.op === "open";
    const app = deps.appName(step.app) ?? step.app;
    const mine = new AbortController();
    running = seeing = mine;
    round++;
    unfollow(); // a new yes takes its place
    mine.signal.addEventListener("abort", stopNative, { once: true });
    cancel.hidden = false;
    code.reset();
    unsure = "";
    say(t(open ? "computer.look.opening" : "computer.look.asking", { app }));
    render();
    if (held) cancel.focus();
    if (looking) await untilStopped(looking, mine.signal, undefined);
    let end = await untilStopped(ask(step, control, false, () => !mine.signal.aborted), mine.signal, "unknown" as const, LAST_WORD_MS);
    mine.signal.removeEventListener("abort", stopNative);
    running = seeing = undefined;
    steps = steps?.filter(s => s !== step);
    if (disposed) return;
    const stopped = mine.signal.aborted;
    if (end === "opened" || (open && stopped)) look.opened(); // after a Stop too: whether an app runs is read from native
    if (stopped && (isNoPicture(end) || end === "not_shown" || end === "declined")) end = "stopped";
    if (end === "picture" && !stopped) { follow = { control, app: step.app }; later(follow); }
    const holds = document.activeElement === cancel;
    cancel.hidden = !follow;
    render();
    say(`${ending(end, open, app)}${follow ? ` ${t("computer.look.goesOn")}` : ""}`, end !== "picture" && end !== "opened");
    if (holds && !follow) check.focus();
    if (end === "code") code.ask();
  }

  /** The part of the window with this list is not on the screen. */
  function away(): boolean {
    if (globalThis.document?.hidden) return true;
    for (let at: HTMLElement | null = root; at; at = at.parentElement) if (at.hidden || at.style.display === "none") return true;
    return false;
  }
  function later(mine: Follow) {
    if (disposed || mine !== follow) return;
    clearTimeout(timer);
    timer = setTimeout(() => void next(mine), FOLLOW_MS);
  }
  /** Take the next picture of that app, if one is asked for. Native refuses it without a yes that holds. */
  async function next(mine: Follow): Promise<void> {
    if (disposed || mine !== follow) return;
    // Nothing is looked at while nobody can see that it is, or press Stop here.
    if (working || running || away()) return later(mine);
    if (look?.control() !== mine.control || deps.appName(mine.app) === null) {
      // The pane reads the host again when the window comes back, so once is no end.
      if (mine.missed) return leave(t("computer.look.ended"));
      mine.missed = true;
      return later(mine);
    }
    mine.missed = false;
    const since = round;
    const found = await offers().catch(() => null);
    if (disposed || mine !== follow) return;
    if (!found || since !== round || away() || look.control() !== mine.control) return later(mine);
    const step = found.find(s => s.op === "picture" && s.app === mine.app);
    relist(found.filter(s => s !== step));
    if (!step) return later(mine);
    const app = deps.appName(mine.app) ?? mine.app;
    const work = ask(step, mine.control, true, () => mine === follow);
    looking = work;
    const end = await work;
    looking = undefined;
    if (disposed || mine !== follow) return; // stopped, or another yes
    if (end === "needsYes") steps = [step, ...(steps ?? [])];
    if (isNoPicture(end) || end === "not_shown") { if (!running) say(beside(ending(end, false, app)), true); }
    else if (end !== "picture" && end !== "gone" && end !== "busy" && end !== "unreachable" && end !== "notTaken") {
      leave(ending(end, false, app));
      if (end === "code" && !running) code.ask();
    }
    later(mine);
  }
  /** Drawn again only when it changed, and the keyboard stays at the same step. */
  function relist(found: WaitingStep[]) {
    if (JSON.stringify(found) === JSON.stringify(steps)) return;
    const was = steps?.[[...list.children].findIndex(row => row.contains(document.activeElement))];
    steps = found;
    render();
    if (!was) return;
    const row = list.children[found.findIndex(s => s.runId === was.runId && s.stepId === was.stepId)];
    ((row?.lastElementChild as HTMLElement | null | undefined) ?? check).focus();
  }

  /** BIL-11: start the one waiting step an outside program names. The list comes from the server first,
   * so the program cannot describe a step, only point at one. */
  async function startFor(named: ExternalStep, source: ExternalSource, gone: AbortSignal): Promise<StepOutcome> {
    if (disposed || working || running) return { ok: false, sent: false, reason: "another step is in progress" };
    await refresh();
    const step = steps?.find(s => !isSight(s) && s.runId === named.runId && s.stepId === named.stepId && s.app === named.app);
    if (!step) return { ok: false, sent: false, reason: "no such step waits for this computer" };
    return run(step, source, gone);
  }

  async function forgetKey(): Promise<void> {
    if (disposed || working || running) return;
    if (follow) stop(); // the key goes, and the looks with it
    working = true;
    render();
    say(t("computer.working"));
    let left: unknown;
    try {
      left = await invoke("computer_executor_forget", { ts: deps.now() });
    } catch (e) {
      left = /no platform dispatch key/.test(String(e)) ? "off" : /in progress/.test(String(e)) ? "busy" : "failed";
    }
    working = false;
    if (["removed", "nothing", "unconfirmed"].includes(String(left))) deps.forgotten?.();
    if (disposed) return;
    render();
    if (left === null) { say(""); return; } // the user said no
    const key = { removed: "forgotten", nothing: "noKey", unconfirmed: "forgetLater", off: "off", busy: "busy" }[String(left)] ?? "forgetFailed";
    say(t(`computer.work.${key}`), !["removed", "nothing"].includes(String(left)));
  }

  const actions = el("div", "cp-inline");
  actions.append(check, cancel, forget);
  root.append(el("div", "rail-section-label", t("computer.work.title")), el("p", "cp-hint", t("computer.work.note")), list, status, inFront, ...(deps.outside ? [outside] : []), reading, code.element, actions, el("p", "cp-hint", t("computer.work.forgetNote")));
  render();
  return {
    element: root,
    refresh,
    startFor,
    /** The session or the allowed apps changed: a step may be startable now, or no longer. */
    update: () => { if (!disposed) render(); },
    /** Stop, handoff or the end of the session. */
    stop,
    dispose: () => { disposed = true; code.dispose(); reading.replaceChildren(); stop(); void heard?.then(off => off()); },
  };
}
