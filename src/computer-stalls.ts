// BIL-01: computer steps the server reports as stuck, also those of another computer of this account.
// OFF by default (bv.flags.computerStalls), and the server has its own switch: 404 means off. A stuck
// step is information. Nothing here retries, settles or ends a step. The one thing the user can do,
// saying that they checked an action whose result is unknown, is asked and sent natively.
import { apiFetch, type RequestOpts } from "./client";
import type { Translator } from "./i18n";

export interface Stall {
  id: string;
  kind: "takeover_unsettled" | "return_unsettled" | "turn_overdue" | "computer_silent";
  since: string;
  effectId: string | null;
  effectHash: string | null;
  abandonable: boolean;
}
const KINDS = ["takeover_unsettled", "return_unsettled", "turn_overdue", "computer_silent"];

/** While a session runs or something is stuck. The server's finest signal is 15 s. */
export const STALL_POLL_MS = 5_000;
/** Otherwise: a step of another computer, or one that got stuck before the app was opened. */
export const STALL_IDLE_MS = 60_000;
/** The server has it switched off. */
export const STALL_OFF_MS = 5 * 60_000;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The answer, or null when it proves nothing. One bad entry spoils it: a missing id would clear an alert. */
export function stallsOf(body: unknown): { stalls: Stall[]; truncated: boolean } | null {
  const b = body as { stalls?: unknown; truncated?: unknown } | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.stalls) || typeof b.truncated !== "boolean") return null;
  const stalls: Stall[] = [];
  for (const s of b.stalls as Array<Record<string, unknown> | null>) {
    if (!s || typeof s.id !== "string" || !/^[0-9a-f]{32}$/.test(s.id) || !KINDS.includes(String(s.kind))
      || typeof s.since !== "string" || !Number.isFinite(Date.parse(s.since)) || typeof s.abandonable !== "boolean") return null;
    const effect = typeof s.effectId === "string" && UUID.test(s.effectId) && typeof s.effectHash === "string" && /^[0-9a-f]{64}$/.test(s.effectHash);
    if (!effect && (s.effectId !== null || s.abandonable)) return null;
    stalls.push({ id: s.id, kind: s.kind as Stall["kind"], since: s.since, effectId: effect ? String(s.effectId) : null,
      effectHash: effect ? String(s.effectHash) : null, abandonable: s.abandonable });
  }
  return { stalls, truncated: b.truncated };
}

export interface StallDeps {
  t: Translator;
  locale: () => string;
  /** GET /executor/v1/stalls of the signed-in account. Rejects when there was no answer. */
  read: (signal: AbortSignal) => Promise<{ status: number; body: unknown }>;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** A computer session runs here. */
  active: () => boolean;
  now?: () => number;
}

/** Read with the owner's own sign-in, held by the host. */
export const readServerStalls = (cfg: RequestOpts["cfg"], save?: RequestOpts["save"], fetchImpl?: RequestOpts["fetchImpl"]): StallDeps["read"] =>
  signal => apiFetch("/executor/v1/stalls", { cfg, save, signal, raw: true, fetchImpl });

export function createStallScreen(deps: StallDeps) {
  const { t } = deps;
  const now = deps.now ?? Date.now;
  const root = document.createElement("div");
  root.className = "cc-stuck";
  root.hidden = true;
  const list = document.createElement("div");
  list.setAttribute("role", "alert");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const title = document.createElement("div");
  title.className = "rail-section-label";
  title.textContent = t("computer.stuck.title");
  root.append(title, list, status);

  let shown: Stall[] = [];
  let more = false;
  let disposed = false;
  let sending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: AbortController | undefined;
  let due = 0;
  let buttons: HTMLButtonElement[] = [];

  const say = (text: string, error = false) => { status.textContent = text; status.className = error ? "cp-error" : "cp-sub"; };
  const line = (cls: string, text: string) => {
    const p = document.createElement("p");
    p.className = cls;
    p.textContent = text;
    return p;
  };

  function render() {
    root.hidden = !shown.length;
    buttons = [];
    list.replaceChildren(...shown.map(s => {
      const card = document.createElement("div");
      card.className = "cc-perm";
      card.append(line("cp-error", t(`computer.stuck.${!s.effectId ? "waiting" : s.kind === "turn_overdue" ? "overdue" : "unknown"}`)),
        line("cp-sub", t("computer.stuck.since", { time: new Intl.DateTimeFormat(deps.locale(), { dateStyle: "short", timeStyle: "short" }).format(new Date(s.since)) })));
      if (s.abandonable) {
        const checked = document.createElement("button");
        checked.type = "button";
        checked.className = "set-btn";
        checked.textContent = t("computer.stuck.checked");
        checked.disabled = sending;
        checked.addEventListener("click", () => void giveUp(s));
        buttons.push(checked);
        card.append(checked);
      } else if (s.effectId && s.kind === "computer_silent") card.append(line("cp-hint", t("computer.stuck.later")));
      return card;
    }), ...(more ? [line("cp-hint", t("computer.stuck.more"))] : []));
  }

  function take(answer: { stalls: Stall[]; truncated: boolean }) {
    // A cut answer clears nothing: what is not in it may only have been left out.
    const next = answer.truncated ? [...answer.stalls, ...shown.filter(s => !answer.stalls.some(a => a.id === s.id))] : answer.stalls;
    const same = more === answer.truncated && next.length === shown.length && next.every((s, i) => s.id === shown[i].id && s.abandonable === shown[i].abandonable);
    if (same) return; // an alert that is drawn again would be read out again
    if (!next.length) say("");
    shown = next;
    more = answer.truncated;
    render();
  }

  const schedule = (ms: number) => {
    clearTimeout(timer);
    if (disposed) return;
    due = now() + ms;
    timer = setTimeout(() => void poll(), ms);
  };

  async function poll(): Promise<void> {
    if (disposed || flight) return;
    clearTimeout(timer);
    const mine = flight = new AbortController();
    const limit = setTimeout(() => mine.abort(), 10_000);
    let off = false;
    try {
      const { status: code, body } = await deps.read(mine.signal);
      const answer = code === 200 ? stallsOf(body) : null;
      off = code === 404;
      if (!disposed && answer) take(answer);
    } catch { /* no answer is no information: what is shown stays */ } finally {
      clearTimeout(limit);
      flight = undefined;
      schedule(off ? STALL_OFF_MS : deps.active() || shown.length ? STALL_POLL_MS : STALL_IDLE_MS);
    }
  }

  async function giveUp(s: Stall): Promise<void> {
    if (disposed || sending || !shown.includes(s)) return;
    // The cards stay as they are: an alert that is drawn again is read out again and loses the focus.
    const busy = (on: boolean) => { sending = on; for (const b of buttons) b.disabled = on; };
    const pressed = buttons[shown.filter(x => x.abandonable).indexOf(s)];
    busy(true);
    say(t("computer.working"));
    let left: unknown;
    try {
      left = await deps.invoke("computer_effect_give_up", { effectId: s.effectId, effectHash: s.effectHash, ts: now() });
    } catch { left = "failed"; }
    busy(false);
    if (disposed) return;
    if (left === true) { // the server has confirmed it, whatever the next answer still lists
      shown = shown.filter(x => x.effectId !== s.effectId);
      render();
    } else pressed?.focus?.();
    // null: the user said no. false: it changed meanwhile, and the next answer shows how.
    if (left === true || left === null) say("");
    else say(t(left === false ? "computer.stuck.changed" : "computer.stuck.failed"), true);
    if (left !== null) void poll();
  }

  return {
    element: root,
    poll,
    /** A session started or ended: the next look may have to come sooner. */
    update: () => { if (deps.active() && !flight && due - now() > STALL_POLL_MS && due - now() <= STALL_IDLE_MS) schedule(STALL_POLL_MS); },
    dispose: () => { disposed = true; clearTimeout(timer); flight?.abort(); },
  };
}
