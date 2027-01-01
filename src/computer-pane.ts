/**
 * Computer control pane (plan 5.8). Off until the user starts a session. It explains the two
 * macOS permissions (Screen Recording, Accessibility) before anything else, lets the user
 * pick the apps an agent may use, and shows the running session (actions left, time left,
 * Stop). The test button takes one governed screenshot of an allowed app.
 */
import { createHandoff, type Supervisor, type Ticket, type Target } from "./computer-handoff";
import { untilStopped } from "./until-stopped";
import { settleWithin, STOP_STEP_TIMEOUT_MS } from "./hard-stop";
import type { GateFn } from "./browser";
import { ltr } from "./bidi";
import { computerActionToGate, governedComputer, isChanged, isCovered, type ComputerAction, type ComputerDriver, type ComputerResult, MENU_OPEN, NOT_BEHIND, readsBack, type TargetApp, UNSEEN, worksBehind } from "./computer";
import { createDispatchTurn, nativeDispatchPort, refusalOf, type DispatchPort, type ReadRun, type Refusal, type StepRef } from "./computer-dispatch";
import { createWorkScreen, type StepProgress } from "./computer-work";
import { looksOn } from "./computer-look";
import { stopAfterSleep } from "./sleep-signal";
import { createComputerReview } from "./computer-review";
import { externalComputerDriver } from "./computer-external";
import { createExternalBridge } from "./computer-external-bridge";
import { createSourcesPanel } from "./computer-sources";
import { createTrail, trailOn } from "./computer-trail";
import { createTrialScreen } from "./computer-trial";
import { createStallScreen, type StallDeps } from "./computer-stalls";
import type { Translator } from "./i18n";
import { type ComputerPlatform, isMacHost, wordsFor } from "./computer-words";

export type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface ComputerStatus {
  generation: string;
  supported: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  apps: Array<{ bundleId: string; name: string; blocked: string | null }>;
  allowApps: string[];
  /** BIL-04: allowed only while its trial runs, not by the user's own list. */
  trialApp?: string;
  session: { controlId?: string; manual?: boolean; id: string; actions: number; /** What a click must name: bound to this session, so never one of an earlier session. */ revision?: number; maxActions: number; remainingSecs: number; readGranted: boolean; readBehind?: boolean } | null;
  platform?: ComputerPlatform;
  /** BIL-11: this host names an outside program in its dialog. */
  externalSource?: boolean;
}

/** The host command for an already-gated action: the same fields the gate bound. */
export function tauriComputerDriver(invoke: Invoke, supervised = false): ComputerDriver {
  return {
    async dispatch(action: ComputerAction, app: TargetApp, sessionId: string, token: string | null, background = false): Promise<ComputerResult> {
      const { detail } = computerActionToGate(action, app, sessionId, background);
      const input = { ...(supervised && action.op === "screenshot" ? { supervised: true } : {}), ...(background ? { background: true } : {}), op: action.op, app: app.bundleId, sessionId, x: detail.x, y: detail.y, value: detail.value };
      const out = (await invoke("computer_dispatch", { token, input, ts: Date.now() })) as ComputerResult;
      return { ok: out.ok, pointsWidth: out.pointsWidth, pointsHeight: out.pointsHeight, revision: out.revision, png: out.png, width: out.width, height: out.height, scale: out.width && out.pointsWidth ? out.width / out.pointsWidth : undefined };
    },
  };
}

/** A handover that has not settled after this long is reported as stuck. */
export const HANDOFF_STALL_MS = 10000;
/** How long a preview can be used. Native enforces the same limit itself. */
const PREVIEW_MS = 60_000;
export type StallKind = "take" | "return" | "agent" | "driver";
export interface ComputerPaneDeps { /** BIL-01: the stuck steps the server knows of. OFF by default. */ stalls?: Pick<StallDeps, "read" | "locale" | "names">; /** This computer's key signs nothing any more. */ forgotten?: () => void; dispatchPort?: DispatchPort; readRun?: ReadRun; t: Translator; onStall?: (kind: StallKind | null) => void; invoke: Invoke; gate: (...args: [...Parameters<GateFn>, AbortSignal?, (() => void)?]) => ReturnType<GateFn>; now?: () => number; stopping?: () => boolean }

export function createComputerPane(deps: ComputerPaneDeps) {
  const { invoke } = deps;
  let state: ComputerStatus | null = null;
  const t = wordsFor(deps.t, () => (state ? state.platform ?? {} : undefined));
  const stepEnabled = (() => {
    try { return globalThis.localStorage?.getItem("bv.flags.computerStep") === "1"; }
    catch { return false; }
  })();
  const driver = tauriComputerDriver(invoke, stepEnabled);
  // BIL-07: steps that do not bring the app to the front. OFF by default; then nothing says "background".
  const backgroundEnabled = (() => {
    try { return globalThis.localStorage?.getItem("bv.flags.computerBackground") === "1"; }
    catch { return false; }
  })();
  let background = false; // the person's choice, for one session: a Stop or any other end of it takes it back
  let backgroundOf = ""; // that session; a handover keeps its id
  let behindBox: HTMLInputElement | undefined;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

  const root = el("section", "bp-root cc-root");
  const status = el("div", "cp-sub"); status.setAttribute("role", "status");
  const perms = el("div", "cc-perms");
  const appsBox = el("div", "cc-apps");
  const sessionBox = el("div", "cc-session");
  const shot = el("img", "cc-shot") as HTMLImageElement; shot.hidden = true; shot.alt = t("computer.shotAlt");
  const alertBox = el("p", "cp-error cc-stall"); alertBox.setAttribute("role", "alert"); alertBox.hidden = true;
  let stallKind: StallKind | null = null;
  const raise = (kind: StallKind | null) => {
    if (stallKind === kind) return;
    stallKind = kind;
    alertBox.hidden = kind === null;
    alertBox.textContent = kind ? t(`computer.stall.${kind}`) : "";
    try { deps.onStall?.(kind); } catch { /* a host callback must not break the pane */ }
  };
  const forget = el("button", "set-btn cc-delete", t("computer.deletePreview"));
  forget.type = "button";
  forget.hidden = true;
  root.append(el("div", "rail-section-label", t("computer.title")), el("p", "cp-hint", t("computer.note")), perms, appsBox, el("p", "cp-hint", t(stepEnabled ? "computer.memoryCheck" : "computer.retention")), sessionBox, alertBox, status, forget, shot);

  const review = (() => {
    try {
      // The trail (BIL-08) shows the same and more.
      if (globalThis.localStorage?.getItem("bv.flags.computerReview") === "1" && !trailOn()) return createComputerReview(t);
    } catch { /* disabled */ }
  })();
  if (review) root.append(review.element);
  const trail = trailOn() ? createTrail({ t, invoke, appName: id => state?.apps.find(a => a.bundleId === id)?.name || id }) : undefined;
  if (trail) root.append(trail.element);

  const session: { id: string; readGranted: boolean; readBehind?: boolean } = { id: "", readGranted: false };
  const say = (text: string, error = false) => { status.textContent = text; status.className = error ? "cp-error" : "cp-sub"; };

  let work: ReturnType<typeof createWorkScreen> | undefined;
  let stuck: ReturnType<typeof createStallScreen> | undefined;
  let outside: { bridge: ReturnType<typeof createExternalBridge>; panel: ReturnType<typeof createSourcesPanel> } | undefined;
  // The user's own session runs and is not in their hands: only then may an outside program ask.
  const live = () => !!state && !disposed && !stopping && !stopFailed && !statusFailed && !handoffPending
    && !state.session?.manual && active(state.session) && now() < sessionUntil;
  let trial: ReturnType<typeof createTrialScreen> | undefined;
  /** The session, the apps or the permissions may have changed. */
  const changed = () => {
    trail?.update(!!state && !disposed && !stopping && !stopFailed && active(state.session) && now() < sessionUntil);
    trial?.update(); work?.update(); stuck?.update(); void outside?.bridge.update(live());
  };
  let disposed = false;
  let stopping = false;
  let stopPending: Promise<boolean> | undefined;
  let stopFailed = false;
  let statusRequest = 0;
  let statusFailed = false;
  let clickTarget: { app: TargetApp; width: number; height: number; revision: number } | undefined;
  let pressed: typeof clickTarget;
  let pendingGate: AbortController | undefined;
  let handoffPending: symbol | undefined;
  const handoffEnabled = (() => {
    try { return globalThis.localStorage?.getItem("bv.flags.computerHandoff") === "1"; }
    catch { return false; }
  })();
  const FOCUS_BACK_MS = 300;
  const authority = (s: ComputerStatus["session"]) => s?.controlId ?? s?.id;
  let takeOver: (() => void) | undefined;
  let preview = 0;
  let previewApp = "";
  let pendingPng: string | undefined;
  let previewExpiry: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  let pendingRevision: number | undefined;
  let pendingClick: ((result: "clicked" | "unconfirmed") => void) | undefined;
  const now = deps.now ?? Date.now;
  const turns = createHandoff(now);
  let acknowledged: { sessionId: string; control: string } | undefined;
  const suspended = new Set<string>();
  let sessionUntil = 0;
  const scope = (s: ComputerStatus, control = authority(s.session), manual = s.session?.manual ?? false) =>
    JSON.stringify([s.generation, s.session?.id, control, manual, s.accessibility, s.screenRecording, [...s.allowApps].sort(),
    s.apps.filter(a => a.blocked && s.allowApps.includes(a.bundleId)).map(a => a.bundleId).sort()]);
  let lastScope = "";
  let target: { sessionId: string; id: string } | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  // A click that was handed to native and not answered yet. Whoever ends it here cannot know how it ended.
  let acting: { name: string } | undefined;
  let unsure = ""; // said until native tells, or the person goes on
  const clearPreview = () => {
    preview++;
    clearTimeout(previewExpiry);
    deadline = 0;
    pendingPng = undefined;
    forget.textContent = t("computer.deletePreview");
    pendingRevision = undefined;
    pendingClick?.("unconfirmed");
    pendingClick = undefined;
    clickTarget = pressed = undefined;
    pendingGate?.abort();
    pendingGate = undefined;
    forget.hidden = true;
    previewApp = "";
    shot.hidden = true;
    shot.removeAttribute("src");
    if (acting) unsure = t("computer.work.unknown", { app: acting.name });
    say(unsure, !!unsure);
  };
  const expirePreview = () => {
    clearPreview();
    say(t("computer.refreshPreview"), true);
  };
  const armExpiry = (until: number) => {
    const owner = preview;
    deadline = until;
    previewExpiry = setTimeout(() => { if (owner === preview) expirePreview(); }, Math.max(0, until - now()));
  };
  const removeImage = () => {
    if (!disposed && previewApp) clearPreview();
  };
  forget.addEventListener("click", removeImage);
  // Chat transitions also retire the local review and its opt-in.
  const discardPreview = () => { turns.cancel(); review?.reset(); removeImage(); };
  let recheckingId = "";
  const resetSession = () => {
    turns.cancel();
    recheckingId = "";
    review?.setActive(false);
    clearTimeout(expiry);
    session.id = "";
    session.readGranted = false;
    clearPreview();
    raise(null);
    changed();
  };
  const revisionOf = (s: ComputerStatus["session"]) => s?.revision ?? s?.actions;
  const active = (s: ComputerStatus["session"]) =>
    !!s && s.remainingSecs > 0 && s.actions < s.maxActions;
  const canRead = (s: ComputerStatus, id: string) =>
    !s.session?.manual && s.supported && s.accessibility && s.screenRecording && active(s.session)
    && s.allowApps.includes(id) && !s.apps.some(a => a.bundleId === id && a.blocked);

  const permCard = (key: "screen" | "accessibility", granted: boolean) => {
    const card = el("div", "cc-perm");
    const head = el("div", "cp-row-between");
    head.append(el("div", "company-name", t(`computer.perm.${key}`)), el("span", granted ? "cc-ok" : "cc-missing", granted ? t("computer.granted") : t("computer.notGranted")));
    card.append(head, el("p", "cp-hint", t(`computer.perm.${key}Why`)));
    if (!granted) {
      const row = el("div", "cp-inline");
      const ask = el("button", "set-btn", t("computer.ask"));
      ask.addEventListener("click", () => void invoke("computer_request_access", { kind: key }).then(refresh, e => say(message(e), true)));
      const open = el("button", "set-btn", t("computer.openSettings"));
      open.addEventListener("click", () => void invoke("computer_open_settings", { pane: key }).catch(e => say(said(message(e), ""), true)));
      row.append(ask, open);
      card.append(row);
      if (key === "screen") card.append(el("p", "cp-hint", t("computer.restartNote")));
    }
    return card;
  };

  // One host write at a time. Keep later checkbox changes relative to the latest selection.
  let desiredApps: Set<string> | null = null;
  let savingApps = false;
  async function saveApps() {
    if (savingApps) return;
    savingApps = true;
    statusRequest++;
    try {
      // Unmount retires the UI, not an already accepted change (including a revocation).
      while (desiredApps) {
        const sent: Set<string> = desiredApps;
        try {
          await invoke("computer_set_allow", { apps: [...sent] });
        } catch (e) {
          if (!disposed) say(message(e), true);
        }
        if (desiredApps === sent) desiredApps = null;
      }
      if (!disposed) {
        appsBox.replaceChildren();
        await refresh();
      }
    } finally {
      savingApps = false;
    }
  }

  const renderApps = (s: ComputerStatus) => {
    appsBox.replaceChildren(el("div", "rail-section-label", t("computer.apps")), el("p", "cp-hint", t("computer.appsNote")));
    const allowed = new Set([...(desiredApps ?? s.allowApps), ...(s.trialApp ? [s.trialApp] : [])]);
    const known = new Set(s.apps.map(a => a.bundleId));
    const rows = [...s.apps, ...s.allowApps.filter(id => !known.has(id)).map(id => ({ bundleId: id, name: id, blocked: null }))];
    for (const a of rows) {
      const label = el("label", "cc-app");
      const box = el("input") as HTMLInputElement;
      box.type = "checkbox"; box.checked = allowed.has(a.bundleId); box.disabled = !!a.blocked || a.bundleId === s.trialApp;
      box.addEventListener("change", () => {
        if (disposed || state !== s || box.disabled || !appsBox.contains(box)) return;
        discardPreview();
        const next = new Set(desiredApps ?? allowed);
        if (s.trialApp) next.delete(s.trialApp);
        if (box.checked) next.add(a.bundleId); else next.delete(a.bundleId);
        desiredApps = next;
        void saveApps();
      });
      label.append(box, el("span", "", a.name || a.bundleId), ltr(el("span", "cp-sub mono", a.bundleId)));
      if (a.blocked) label.append(el("span", "cp-sub", `· ${a.blocked}`));
      appsBox.append(label);
    }
  };

  // Local and emergency Stop share one bounded request. Never let a late status
  // or a failed teardown restore the old session's cached screen permission.
  function stop(): Promise<boolean> {
    if (stopPending) return stopPending;
    if (disposed) return Promise.resolve(false);
    stopping = true;
    background = false;
    work?.stop();
    handoffPending = undefined;
    statusRequest++;
    resetSession();
    sessionBox.replaceChildren();
    stopPending = (async () => {
      try {
        const reply = await settleWithin(invoke("computer_session_stop", { ts: Date.now() }), STOP_STEP_TIMEOUT_MS);
        return reply.ok;
      } catch {
        return false;
      }
    })().then(ok => {
      stopping = false;
      stopPending = undefined;
      stopFailed = !ok;
      if (!disposed) {
        if (ok) {
          void refresh();
        } else {
          say(t("kill.failedComputer"), true);
          const retry = el("button", "set-btn cc-stop", t("computer.stop"));
          retry.addEventListener("click", () => { if (stopFailed && sessionBox.contains(retry)) void stop(); });
          sessionBox.replaceChildren(retry);
        }
      }
      return ok;
    });
    return stopPending;
  }

  const renderSession = (s: ComputerStatus) => {
    takeOver = undefined;
    sessionBox.replaceChildren();
    const permitted = s.accessibility && s.screenRecording;
    // A trial needs a session first, and its app is in no list before that.
    const ready = permitted && (s.allowApps.length > 0 || !!trial?.available());
    if (s.session && active(s.session)) {
      session.id = s.session.controlId ?? s.session.id;
      if (backgroundOf !== s.session.id) background = false;
      backgroundOf = s.session.id;
      review?.setActive(permitted && s.allowApps.length > 0);
      session.readGranted = s.session.readGranted;
      session.readBehind = s.session.readBehind || undefined;
      sessionUntil = now() + s.session.remainingSecs * 1000;
      expiry = setTimeout(() => {
        handoffPending = undefined;
        statusRequest++;
        resetSession();
        renderSession({ ...s, session: null });
      }, s.session.remainingSecs * 1000);
      const banner = el("div", "cc-banner", t("computer.active", {
        actions: String(s.session.actions), max: String(s.session.maxActions),
        minutes: String(Math.floor(s.session.remainingSecs / 60)), seconds: String(s.session.remainingSecs % 60).padStart(2, "0"),
      }));
      banner.setAttribute("role", "status");
      const stopButton = el("button", "set-btn cc-stop", t("computer.stop"));
      stopButton.addEventListener("click", () => {
        if (!disposed && state === s && sessionBox.contains(stopButton)) void stop();
      });
      const manual = !!s.session.manual;
      if (handoffEnabled && s.session.controlId) {
        const controlId = s.session.controlId;
        const originalId = s.session.id;
        const button = el("button", manual ? "set-btn cc-handoff" : "set-btn cc-handoff cc-stop", t(manual ? "computer.return" : "computer.take"));
        const change = async () => {
          if (disposed || stopping || deps.stopping?.() || handoffPending || state !== s
            || !sessionBox.contains(button) || session.id !== controlId) return;
          const transfer = Symbol();
          suspended.add(originalId);
          handoffPending = transfer;
          turns.cancel();
          work?.stop();
          button.disabled = true;
          statusRequest++;
          // Retire all action authority immediately. Keep only the hidden
          // review until the host confirms the same session and scope.
          clearPreview();
          session.id = "";
          session.readGranted = false;
          review?.suspend();
          changed();
          let error: string | undefined;
          const stuck = setTimeout(() => { if (!disposed && handoffPending === transfer) raise(manual ? "return" : "take"); }, HANDOFF_STALL_MS);
          try {
            await invoke("computer_handoff", { controlId, manual: !manual, ts: Date.now() });
          } catch (e) { error = message(e); }
          clearTimeout(stuck);
          if (disposed || handoffPending !== transfer) return;
          raise(null);
          handoffPending = undefined;
          if (await track(readStatus({ controlId, manual, failed: error !== undefined })) && error && !disposed && !stopping) say(error, true);
        };
        if (!manual) takeOver = () => void change();
        button.addEventListener("click", change);
        sessionBox.append(button);
      }
      if (manual) {
        sessionBox.append(banner, el("p", "cp-hint", t("computer.manual")), stopButton);
        return;
      }
      const pick = el("select", "company-input") as HTMLSelectElement;
      pick.setAttribute("aria-label", t("computer.apps"));
      // A focus refresh retires the image, not the user's choice. Never
      // silently switch to another allowed app when a target is lost.
      const previous = target ? (target.sessionId === session.id ? target.id : "") : s.allowApps[0];
      const selected = previewApp || previous;
      const id = selected && canRead(s, selected) ? selected : "";
      target = { sessionId: session.id, id };
      if (!id) {
        const placeholder = el("option", "", t("computer.apps"));
        placeholder.value = "";
        placeholder.disabled = true;
        pick.append(placeholder);
      }
      for (const appId of s.allowApps) {
        const option = el("option", "", s.apps.find(a => a.bundleId === appId)?.name || appId);
        option.value = appId;
        option.disabled = !canRead(s, appId);
        pick.append(option);
      }
      pick.value = id;
      const test = el("button", "set-btn", t("computer.testShot"));
      const current = () => !disposed && state === s && session.id === authority(s.session) && sessionBox.contains(pick);
      pick.addEventListener("change", () => {
        if (!current()) return;
        turns.cancel();
        clearPreview();
        target = { sessionId: session.id, id: pick.value };
        test.disabled = !pick.value || !canRead(s, pick.value);
      });
      test.disabled = !id;
      test.addEventListener("click", () => {
        if (!current() || test.disabled || !pick.value || target?.id !== pick.value) return;
        void screenshot({ bundleId: pick.value, name: pick.selectedOptions[0]?.textContent ?? undefined });
      });
      const row = el("div", "cp-inline"); row.append(pick, test, stopButton);
      sessionBox.append(banner, row);
      // Windows and Linux give keys to the window in front only.
      if (backgroundEnabled && isMacHost(s.platform)) {
        const label = el("label", "cc-app");
        const box = el("input") as HTMLInputElement;
        box.type = "checkbox"; box.checked = background;
        behindBox = box;
        box.addEventListener("change", () => {
          if (!current()) return;
          // A question that is open now was about the other way of doing it.
          clearPreview();
          background = box.checked;
        });
        label.append(box, el("span", "", t("computer.background")));
        sessionBox.append(label, el("p", "cp-hint", t("computer.backgroundNote")));
      }
    } else {
      session.id = ""; session.readGranted = false;
      const start = el("button", "set-btn", t("computer.start"));
      start.disabled = !ready;
      start.addEventListener("click", async () => {
        if (disposed || stopping || stopFailed || deps.stopping?.() || start.disabled || !sessionBox.contains(start)) return;
        start.disabled = true;
        unsure = "";
        try {
          await invoke("computer_session_start", { generation: s.generation, ts: Date.now() });
          if (sessionBox.contains(start)) await refresh();
        } catch (e) {
          if (!disposed && sessionBox.contains(start)) say(message(e), true);
        } finally {
          if (!disposed && sessionBox.contains(start)) start.disabled = !ready;
        }
      });
      sessionBox.append(el("p", "cp-hint", t(ready ? "computer.startNote" : "computer.notReady")), start);
    }
  };

  let reading: Promise<boolean> | undefined;
  const track = (read: Promise<boolean>) => {
    reading = read;
    void read.finally(() => { if (reading === read) reading = undefined; });
    return read;
  };
  const refresh = () => track(readStatus());
  const allowedIn = (s: ComputerStatus) => s.allowApps.filter(id => canRead(s, id)); // as the pane: a name can block an app too
  /** For outside programs: joins a reading that is on its way, so the pane's own is not thrown away. */
  const join = () => reading ?? refresh();
  async function readStatus(transfer?: { controlId: string; manual: boolean; failed: boolean }): Promise<boolean> {
    if (disposed || stopping || stopFailed || handoffPending) return false;
    statusFailed = false;
    const request = ++statusRequest;
    // A host that never answers is as stuck as one that errors.
    const silent = setTimeout(() => { if (!disposed && request === statusRequest) raise("driver"); }, HANDOFF_STALL_MS);
    try {
      const fresh = (await invoke("computer_status")) as ComputerStatus;
      clearTimeout(silent);
      if (disposed || request !== statusRequest) return false;
      clearTimeout(expiry);
      if (stallKind === "driver") raise(null);
      const nextScope = scope(fresh);
      // Only a local handoff may rotate control without losing history.
      // Reconstruct the pre-transfer scope from the fresh host response.
      const sameTransfer = transfer && fresh.session?.controlId && fresh.session.id &&
        scope(fresh, transfer.controlId, transfer.manual) === lastScope &&
        (transfer.failed ? nextScope === lastScope :
          fresh.session.controlId !== transfer.controlId && fresh.session.manual === !transfer.manual);
      // Never infer native confirmation from status after a lost return reply.
      if (fresh.session?.manual) suspended.add(fresh.session.id);
      if (sameTransfer && transfer?.manual && !transfer.failed && fresh.session?.manual === false && fresh.session.controlId) {
        acknowledged = { sessionId: fresh.session.id, control: fresh.session.controlId };
        suspended.delete(fresh.session.id);
      }
      if (!sameTransfer && lastScope && lastScope !== nextScope) discardPreview();
      lastScope = nextScope;
      const revision = clickTarget?.revision ?? pendingRevision;
      if (revision !== undefined && revision !== revisionOf(fresh.session)) expirePreview();
      if (!active(fresh.session) || (!sameTransfer && authority(fresh.session) !== (recheckingId || session.id)) || !fresh.supported) {
        resetSession();
      } else if (previewApp && !canRead(fresh, previewApp)) {
        clearPreview();
      }
      recheckingId = "";
      state = fresh;
      if (!state.supported) { perms.replaceChildren(el("p", "cp-hint", t(state.platform?.otherSession ? "computer.unsupportedWayland" : "computer.unsupported"))); appsBox.replaceChildren(); sessionBox.replaceChildren(); return false; }
      // Only macOS has these two permissions. Elsewhere the list of allowed apps is the consent.
      perms.replaceChildren(...(isMacHost(state.platform) ? [permCard("screen", state.screenRecording), permCard("accessibility", state.accessibility)] : []));
      renderApps(state);
      renderSession(state);
      changed();
      if (transfer && sameTransfer) review?.begin()?.(transfer.failed ? "unchanged" : transfer.manual ? "returned" : "taken");
      return true;
    } catch (e) {
      clearTimeout(silent);
      if (disposed || request !== statusRequest) return false;
      statusFailed = true;
      resetSession();
      say(message(e), true);
      raise("driver");
      return false;
    }
  }

  const said = (why: string, app: string) => {
    const known = refusalOf(why);
    return known === "slow" || known === "notFront" || known === "noPermission" || known === "locked" ? t(`computer.work.${known}`, { app }) : why;
  };
  /** Why the last capture gave no picture, for a step that needed it. */
  let unshot: Refusal | undefined;
  async function screenshot(app: TargetApp, behind = background): Promise<void> {
    if (disposed || stopping || stopFailed || deps.stopping?.() || savingApps || !session.id || !state || !canRead(state, app.bundleId)) return;
    unsure = "";
    clearPreview();
    previewApp = app.bundleId;
    forget.hidden = false;
    unshot = undefined;
    const request = preview;
    const recordOutcome = review?.begin();
    // An approval belongs to the session that requested it, even if the host replaces it while waiting.
    const snapshot = { ...session };
    const current = () => request === preview && snapshot.id === session.id;
    say(t("computer.working"));
    try {
      const controller = new AbortController();
      pendingGate = controller;
      const gate: GateFn = (kind, detail) => deps.gate(kind, detail, controller.signal, takeOver ? () => { if (current()) takeOver?.(); } : undefined);
      const out = await governedComputer({ op: "screenshot" }, app, snapshot, gate, {
        dispatch: async (...args) => {
          if (!current() || deps.stopping?.()) return { ok: false };
          if (stepEnabled) armExpiry(now() + PREVIEW_MS);
          return driver.dispatch(...args);
        },
      }, behind);
      if (!current()) return;
      if (!out.ok) { say(out.reason, true); return; }
      // A stalled host refresh must not keep a deleted PNG in this async frame.
      pendingPng = out.result.png;
      delete out.result.png;
      const applied = await refresh();
      if (!current()) return;
      if (!applied || deps.stopping?.()) { clearPreview(); return; }
      if (!out.result.ok || !pendingPng) { say(out.result.error ?? t("computer.failed"), true); return; }
      const { pointsWidth: width, pointsHeight: height, revision } = out.result;
      if (stepEnabled && (!width || !height || width <= 0 || height <= 0 || !Number.isFinite(width + height)
        || !deadline || now() >= deadline || !Number.isSafeInteger(revision)
        || !revision || revision !== revisionOf(state.session))) { expirePreview(); return; }
      shot.src = `data:image/png;base64,${pendingPng}`;
      pendingPng = undefined;
      shot.hidden = false;
      if (stepEnabled && width && height && revision) {
        clickTarget = { app, width, height, revision };
        // While the phone is asked about an agent's point there is none to choose here.
        say(waiting ? "" : t("computer.choosePoint"));
        return;
      }
      say(t("computer.shotDone", { width: String(out.result.width ?? 0), height: String(out.result.height ?? 0) }));
    } catch (e) {
      if (current()) {
        const why = message(e), known = refusalOf(why);
        if (known === "notFront" || known === "slow" || known === "noPermission" || known === "locked") unshot = known;
        say(isChanged(why) ? t("computer.refreshPreview") : said(why, app.name ?? app.bundleId), true);
      }
    }
    finally {
      if (current()) recordOutcome?.(shot.hidden ? "missing" : "shown");
      if (current() && shot.hidden) {
        pendingPng = undefined;
        clearTimeout(previewExpiry);
        deadline = 0;
        previewApp = "";
        forget.hidden = true;
      }
    }
  }

  // Consume the visible preview before opening approval. A second event,
  // rejection or stale result can never replay the same selection.
  if (stepEnabled) {
    shot.addEventListener("pointerdown", event => {
      pressed = event.isTrusted && event.button === 0 && event.isPrimary && shot.complete && shot.naturalWidth ? clickTarget : undefined;
    });
    shot.addEventListener("pointercancel", () => { pressed = undefined; });
    shot.addEventListener("click", async event => {
      const down = pressed;
      pressed = undefined;
      const selected = clickTarget;
      if (!event.isTrusted || waiting || !selected || selected !== down || event.button !== 0 || shot.hidden || !shot.complete || !shot.naturalWidth
        || disposed || stopping || stopFailed || deps.stopping?.() || savingApps || handoffPending
        || !session.id || !state || !canRead(state, selected.app.bundleId)
        || revisionOf(state.session) !== selected.revision || previewApp !== selected.app.bundleId) return;
      const rect = shot.getBoundingClientRect();
      const x = Math.floor((event.clientX - rect.left) * selected.width / rect.width);
      const y = Math.floor((event.clientY - rect.top) * selected.height / rect.height);
      if (!(rect.width > 0 && rect.height > 0 && x >= 0 && x < selected.width && y >= 0 && y < selected.height)) return;
      const until = deadline;
      const behind = background;
      if (!until || now() >= until) { expirePreview(); return; }
      unsure = "";
      clearPreview();
      armExpiry(until);
      pendingRevision = selected.revision;
      pendingClick = review?.begin();
      forget.textContent = t("panel.cancel");
      forget.hidden = false;
      previewApp = selected.app.bundleId;
      const request = preview;
      const snapshot = { ...session };
      const current = () => request === preview && snapshot.id === session.id && !deps.stopping?.();
      const controller = new AbortController();
      pendingGate = controller;
      const gate: GateFn = (kind, detail) => deps.gate(kind, detail, controller.signal, takeOver ? () => { if (current()) takeOver?.(); } : undefined);
      say(t("computer.working"));
      try {
        const out = await governedComputer({ op: "click", x, y, revision: selected.revision }, selected.app, snapshot, gate, {
          dispatch: async (...args) => {
            if (!current()) return { ok: false };
            if (now() >= until) { expirePreview(); return { ok: false }; }
            pendingRevision = undefined;
            forget.hidden = true;
            clearTimeout(previewExpiry);
            const name = selected.app.name ?? selected.app.bundleId;
            const mine = { name };
            acting = mine;
            const told = t("computer.work.unknown", { app: name });
            try { return await driver.dispatch(...args); }
            catch (e) {
              // Ended here before native answered. Native says "stopped" only where nothing was sent.
              if (!disposed && !current() && message(e) === "stopped" && unsure === told) {
                unsure = "";
                if (status.textContent === told) say(t("computer.work.stopped"), true);
              }
              throw e;
            } finally { if (acting === mine) acting = undefined; }
          },
        }, behind);
        if (!current()) return;
        if (!out.ok) { say(out.reason, true); return; }
        const applied = await refresh();
        if (applied && current()) {
          pendingClick?.(out.result.ok ? "clicked" : "unconfirmed");
          say(t(out.result.ok ? "computer.clicked" : "computer.failed"), !out.result.ok);
        }
      } catch (e) {
        const why = message(e);
        // BIL-07: the app has nothing there that can be pressed in the background, or showed no change after it.
        if (current()) say(isChanged(why) ? t("computer.refreshPreview") : why === NOT_BEHIND ? t("computer.work.notBehind")
          : why === MENU_OPEN || isCovered(why) ? t(`computer.work.${isCovered(why) ? "covered" : "menuOpen"}`, { app: selected.app.name ?? selected.app.bundleId })
          : why === UNSEEN || why.includes("took focus during a background action") ? t("computer.work.unknown", { app: selected.app.name ?? selected.app.bundleId })
          : said(why, selected.app.name ?? selected.app.bundleId), true);
      }
      finally {
        if (request === preview) {
          if (current()) pendingClick?.("unconfirmed");
          pendingClick = undefined;
          clearTimeout(previewExpiry);
          deadline = 0;
          pendingRevision = undefined;
          forget.hidden = true;
          previewApp = "";
          pendingGate = undefined;
        }
      }
    });
  }

  // Native approval can itself return focus. During an ordinary refocus,
  // retire pixels and read authority immediately. Preserve summaries only
  // if the host confirms the same session before the original expiry.
  const onFocus = () => {
    turns.cancel();
    if (disposed || stopping || savingApps || (shot.hidden && previewApp)) return;
    if (review && (session.id || recheckingId)) {
      recheckingId ||= session.id;
      session.id = "";
      session.readGranted = false;
      clearPreview();
      review.suspend();
      changed();
    } else {
      if (shot.hidden && !statusFailed) return;
      resetSession();
    }
    void refresh();
  };
  globalThis.addEventListener?.("focus", onFocus);

  function dispose() {
    globalThis.removeEventListener?.("focus", onFocus);
    disposed = true;
    statusRequest++;
    resetSession();
    raise(null);
    if (waiting) effects.stop();
    awake?.();
    work?.dispose();
    trial?.dispose();
    trail?.dispose();
    stuck?.dispose();
    void outside?.bridge.dispose();
    outside?.panel.dispose();
  }
  const currentFor = (control: string, bundle: string) =>
    () => !!control && handoffEnabled && stepEnabled && !disposed && !stopping &&
      !stopFailed && !deps.stopping?.() && !savingApps && !handoffPending && !!state &&
      session.id === control && state.session?.controlId === control && state.session.manual === false &&
      // Native starts with controlId === id. A remounted pane cannot attest a rotation.
      (state.session.id === control || (acknowledged?.sessionId === state.session.id && acknowledged.control === control)) &&
      !suspended.has(state.session.id) && target?.sessionId === control && target.id === bundle &&
      now() < sessionUntil && canRead(state, bundle);
  // No default caller. A fresh supervisor is required after every handoff.
  function supervise<T extends Ticket, C extends Target>(bundle: string, host: Supervisor<T, C>) {
    const control = session.id;
    return turns.supervise(control, bundle, sessionUntil - now(), currentFor(control, bundle), host).then(result => {
      if (!disposed && result === "stalled") raise("agent");
      else if (!disposed && result === "applied" && stallKind === "agent") raise(null);
      return result;
    });
  }
  // BIL-02 c, d: one effect the phone approved and the server signed. OFF by default: needs the
  // flag and, natively, a pinned dispatch key, and no key exists. The start screen below calls it.
  const effectsOn = () => {
    try { return globalThis.localStorage?.getItem("bv.flags.computerEffect") === "1"; }
    catch { return false; }
  };
  const effects = deps.dispatchPort ?? nativeDispatchPort(invoke, undefined, deps.readRun);
  let waiting = false;
  let awake: (() => void) | undefined;
  // Outcomes that could not be delivered earlier. Never an input.
  const recover = () => { void invoke("computer_executor_recover").catch(() => undefined); };
  if (effectsOn()) recover();
  async function applyDispatch(bundle: string, step: StepRef, signal: AbortSignal, progress: StepProgress = {}) {
    const control = session.id;
    const current = currentFor(control, bundle);
    if (!effectsOn() || waiting || signal.aborted || !current()) return "denied" as const;
    recover();
    // The phone may take minutes, so the wait comes before the turn and its 60 s. The turn checks
    // the whole pane again.
    waiting = true;
    const released = await untilStopped(effects.next(control, step, signal, progress.refused, progress.show), signal, null).finally(() => { waiting = false; });
    if (!released) return "denied" as const;
    const go = !signal.aborted && current();
    if (go) progress.released?.();
    const result = go
      ? await supervise(bundle, createDispatchTurn({ released, invoke, controlId: control, bundleId: bundle, signal, now, nothingSent: progress.nothingSent }))
      : "denied" as const;
    if (result !== "applied") { if (signal.aborted) effects.stop(); else effects.drop(); }
    return result;
  }
  // BIL-02 f: a click an agent asked for. Nobody can approve a point without the picture it is on, so
  // this Mac takes its normal preview first and the phone is asked about the point. The click itself
  // is the next step of that run, with its own approval, and uses the same preview.
  async function applyClick(bundle: string, look: StepRef, signal: AbortSignal, progress: StepProgress) {
    const control = session.id;
    const current = currentFor(control, bundle);
    if (!effectsOn() || waiting || signal.aborted || !current()) return "denied" as const;
    waiting = true;
    let click: StepRef | null = null;
    // A stop takes the question for this picture off the screen, and its yes finds nothing any more. Native
    // hears it too: a picture that is already being taken ends, and no app comes forward for it.
    const end = () => { clearPreview(); effects.stop(); };
    try {
      signal.addEventListener("abort", end, { once: true });
      await untilStopped(screenshot({ bundleId: bundle, name: state?.apps.find(a => a.bundleId === bundle)?.name }, !!look.background), signal, undefined)
        .finally(() => signal.removeEventListener("abort", end));
      if (signal.aborted || !current()) return "denied" as const;
      if (clickTarget?.app.bundleId !== bundle) { progress.refused?.(unshot ?? "noPicture"); return "denied" as const; }
      click = await untilStopped(effects.look(control, look, signal, progress.refused, progress.point, progress.picture), signal, null);
    } finally { waiting = false; }
    if (!click) return "denied" as const;
    if (signal.aborted || !current()) {
      // The pane was left or read again meanwhile, and the preview went with that: say so and end the turn.
      if (signal.aborted) effects.stop();
      else { progress.refused?.("noPicture"); effects.drop(); }
      return "denied" as const;
    }
    return applyDispatch(bundle, click, signal, progress);
  }
  // The start screen of the steps that wait for this Mac. The step runs in the app it names, so
  // that app must be the selected one; choosing it here is the same choice as in the list above.
  const appName = (id: string) => (state && !state.session?.manual && !!session.id && canRead(state, id)
    ? state.apps.find(a => a.bundleId === id)?.name || id : null);
  // BIL-11, OFF by default.
  const outsideOn = (() => {
    try { return globalThis.localStorage?.getItem("bv.flags.computerExternal") === "1"; }
    catch { return false; }
  })();
  work = effectsOn() && stepEnabled && handoffEnabled ? createWorkScreen({
    outside: outsideOn, forgotten: deps.forgotten,
    askHere: async (step, externalSource, signal) => {
      const stop = () => { void invoke("computer_executor_stop").catch(() => undefined); }; // takes the question away
      signal.addEventListener("abort", stop, { once: true });
      try { await invoke("computer_external_step", { controlId: session.id, step, externalSource }); }
      finally { signal.removeEventListener("abort", stop); }
      // The focus that comes back from the native dialog makes this pane read the host again.
      await new Promise(r => setTimeout(r, FOCUS_BACK_MS));
      await join();
    },
    t, invoke, now, appName,
    ...(looksOn() ? { look: {
      control: () => (live() && !deps.stopping?.() ? session.id || undefined : undefined),
      opened: () => void trial?.opened(),
    } } : {}),
    inFront: () => {
      clearPreview();
      background = false;
      if (behindBox) behindBox.checked = false;
    },
    start: async (bundle, offered, signal, progress) => {
      // As chosen when the step was started: a change of mind later is for the next one.
      // A step an outside program named is asked on this Mac without that mode, so it is done in front.
      const step: StepRef = background && !offered.externalSource ? { ...offered, background: true } : offered;
      if (step.background && !worksBehind(step.op)) { progress.refused?.("notBehind"); return "denied"; }
      if (state && target?.id !== bundle && appName(bundle) !== null) {
        clearPreview();
        target = { sessionId: session.id, id: bundle };
        clearTimeout(expiry);
        // The status is older than its countdown: draw what is left now, never the old rest again.
        if (state.session) state.session.remainingSecs = Math.max(0, Math.floor((sessionUntil - now()) / 1000));
        renderSession(state);
      }
      const result = await (step.op === "look" ? applyClick(bundle, step, signal, progress) : applyDispatch(bundle, step, signal, progress));
      return result === "applied" && !readsBack(step.op, !!step.background) ? "sent" : result;
    },
  }) : undefined;
  // MOB-05: what was started before the computer slept is not done after it.
  if (work) awake = stopAfterSleep(() => { work?.stop(); if (waiting) effects.stop(); });
  if (work) root.append(work.element);
  // BIL-04: the app the agent builds. The flag only shows it; the native build switch is the barrier.
  if ((() => { try { return globalThis.localStorage?.getItem("bv.flags.appTrial") === "1"; } catch { return false; } })()) {
    trial = createTrialScreen({ t, invoke, now, after: () => void refresh(),
      onAvailable: () => { if (state && !disposed && !active(state.session)) renderSession(state); },
      control: () => (state?.session && live() ? authority(state.session) : undefined) });
    root.append(trial.element);
    void trial.refresh();
  }
  // BIL-01, OFF by default. Right below the alert of this Mac's own driver and handover.
  const stallsOn = (() => {
    try { return globalThis.localStorage?.getItem("bv.flags.computerStalls") === "1"; }
    catch { return false; }
  })();
  if (stallsOn && deps.stalls) {
    stuck = createStallScreen({ ...deps.stalls, t, invoke, now, active: () => !!state && active(state.session) && now() < sessionUntil });
    alertBox.after(stuck.element);
    void stuck.poll();
  }
  // BIL-11: programs outside this app. The flag only shows it; the native build switch is the barrier.
  if (outsideOn) {
    const panel = createSourcesPanel({ t, invoke, steps: !!work });
    outside = {
      panel,
      bridge: createExternalBridge({
        invoke, fresh: join, state: panel.listening, after: () => void join(),
        intake: {
          now, gate: (kind, detail, signal) => deps.gate(kind, detail, signal), driver: externalComputerDriver(invoke),
          session: () => (state?.session && live() ? { id: authority(state.session)!, active: true, allowApps: allowedIn(state) } : null),
          hostNamesSource: () => state?.externalSource === true,
          audit: () => undefined, // native writes these lines itself, also for a refused request
          signedStep: work?.startFor,
        },
      }),
    };
    root.append(panel.element);
    void panel.refresh();
  }
  return { element: root, supervise, applyDispatch, refresh, screenshot, discardPreview, session, stop, dispose };
}
