// SOH-06: the question whether a run may remember something, where a run is started and where it is looked at.
// OFF: nothing is made and nothing is sent without its flag (memory-consent.ts). With the flag the server still
// decides: an older server, a closed switch or somebody else's run shows nothing.
import { ApiError, apiFetch, captureSession, isCurrentSession, type RequestOpts } from "./client";
import type { Config } from "./config";
import { getLocale, type Translator } from "./i18n";
import { answerConsent, memoryAskOn, parseMemoryAsks, readConsent, runMemoryState, type Ask, type Consent } from "./memory-consent";

const TIMEOUT_MS = 15_000;
const POLL_MS = 15_000;
/** Nothing is asked now, or the run failed: that changes seldom. */
const SLOW_POLL_MS = 60_000;
/** After buttons have moved, a press of the pointer was perhaps meant for another one. */
const SETTLE_MS = 800;
/** What stops something is never held back. */
const STOPS = ".cc-stop, .kill-btn";
/** After the button means the other answer, a press was perhaps still meant for the one before: a double click, a yes used just now. */
const QUIET_MS = 1_000;

export interface MemoryAskDeps {
  t: Translator;
  cfg: Config;
  save?: (c: Config) => void | Promise<void>;
  fetchImpl?: RequestOpts["fetchImpl"];
  runId: string;
  /** Where the run was started; a run of another company is never asked about. */
  companyId?: string;
  /** Still the screen the question belongs to. */
  alive?: () => boolean;
  /** The question goes away while it has the keyboard. */
  leave?: () => void;
}
export interface MemoryAsk { element: HTMLElement; dispose(): void }

let made = 0;
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = text;
  return n;
};
const stateOf = (consent: Consent) => `${consent.state} ${consent.revision}`;
/** An answer that will not be another one the next time; silence or a fault of the server is none. */
const final = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;

/** Null without the flag: the caller then shows what it always did. */
export function openMemoryAsk(d: MemoryAskDeps): MemoryAsk | null {
  if (!memoryAskOn()) return null;
  const { t, cfg, runId } = d;
  const owner = captureSession(cfg);
  const life = new AbortController();
  const number = ++made;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let companyId = "";
  let asked: string | undefined; // the status of the run the shown questions belong to
  let mark: string | undefined;
  let movedAt = -Infinity; // when this section came, changed its size or went: what stands under it moved as well
  let shiftedAt = -Infinity; // when something beside it did, and moved this section
  let questions = new Map<string, ReturnType<typeof question>>();

  const root = make("section", "memory-ask");
  root.hidden = true;
  root.tabIndex = -1; // where the keyboard goes when its question is gone
  const title = make("h3", "", t("memoryAsk.title"));
  title.id = `memory-ask-${number}`;
  root.setAttribute("aria-labelledby", title.id);
  const refused = make("p", "", t("memoryAsk.refused"));
  refused.hidden = true;
  const list = make("ul");
  root.append(title, make("p", "company-sub", t("memoryAsk.help")), refused, list);
  const moved = () => { movedAt = performance.now(); };
  const watch = (run: () => void) => typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
  const own = watch(moved), around = watch(() => { shiftedAt = performance.now(); });
  own?.observe(root);
  const gone = make("span"); // keeps the place of the section for as long as presses under it are held back
  gone.hidden = true;
  /** The section stands last where it can; for what still stands under it a press of the pointer waits until it has settled. */
  function shield(e: MouseEvent) {
    if (!e.isTrusted || !e.detail || performance.now() - movedAt >= SETTLE_MS) return;
    const target = e.target as Element, place = root.isConnected ? root : gone;
    if (!place.parentElement?.parentElement?.contains(target) || place.contains(target) || target.closest(STOPS)) return;
    if (!(place.compareDocumentPosition(target) & 4)) return; // 4: Node.DOCUMENT_POSITION_FOLLOWING
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  document.addEventListener("click", shield, true);

  const holds = () => !!document.activeElement && root.contains(document.activeElement);
  const current = () => !life.signal.aborted && isCurrentSession(cfg, owner) && (d.alive?.() ?? true);
  function dispose() {
    if (life.signal.aborted) return;
    const held = holds();
    life.abort();
    clearTimeout(timer);
    own?.disconnect();
    around?.disconnect();
    for (const q of questions.values()) q.stop();
    questions.clear();
    if (root.isConnected && !root.hidden) {
      root.replaceWith(gone);
      moved();
    } else root.remove();
    root.hidden = true;
    setTimeout(() => { gone.remove(); document.removeEventListener("click", shield, true); }, SETTLE_MS);
    if (held) d.leave?.();
  }
  /** Every request belongs to the sign-in and the screen the question was made for. */
  async function request(path: string, body?: object): Promise<unknown> {
    if (!current()) { dispose(); throw new Error("Inactive question"); }
    const answer = await apiFetch(path, { cfg, save: d.save, fetchImpl: d.fetchImpl, body, method: body ? "POST" : "GET",
      signal: AbortSignal.any([life.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    if (!current()) { dispose(); throw new Error("Inactive question"); }
    return answer;
  }
  const consent = (body: object) => request("/memory/capture-consent", body);

  /** One question. The same states and the same order as on the web (components/memory/RunMemoryAsk.tsx there). */
  function question(ask: Ask) {
    const scope = { companyId, runId, ask };
    const what = t(`memoryAsk.what.${ask.name}`);
    let seen: Consent | null = null;
    // "look": the last look had no answer. Else the state in which an answer was refused; in another state that is over.
    let failed: string | null = null;
    let busy = false;
    let label = "";
    let turnedAt = -Infinity; // when the button last came to mean something else, by an answer or by a look
    let turn = 0; // only the newest look or answer may be shown
    let again: ReturnType<typeof setTimeout> | undefined;

    const row = make("li", "company-row");
    row.hidden = true;
    const button = make("button", "set-btn"); // one button for both answers: the keyboard stays on it
    button.type = "button";
    const good = make("p", "company-sub"); good.setAttribute("role", "status");
    const bad = make("p", "company-error"); bad.setAttribute("role", "alert");
    const said = make("div", "memory-ask-said"); said.append(good, bad);
    row.append(make("span", "company-name", what), button, said);

    const isOpen = () => seen?.state === "ACCEPT";
    function draw() {
      const before = label;
      label = t(isOpen() ? "memoryAsk.revoke" : seen ? "memoryAsk.allow" : "memoryAsk.retry");
      if (before && label !== before) turnedAt = performance.now();
      button.textContent = label;
      button.setAttribute("aria-label", `${label} ${what}`);
      button.setAttribute("aria-disabled", String(busy)); // not switched off: the keyboard would lose it
      button.setAttribute("aria-busy", String(busy));
      good.textContent = !seen ? ""
        : isOpen() ? t("memoryAsk.until", { time: new Intl.DateTimeFormat(getLocale(), { timeStyle: "short" }).format(seen.expiresAtMs) })
        : seen.state === "USED" ? t("memoryAsk.used") : seen.state === "EXPIRED" ? t("memoryAsk.expired") : "";
      bad.textContent = failed === "look" || (failed && seen && failed === stateOf(seen)) ? t("memoryAsk.failed") : "";
      row.hidden = !seen && !failed;
    }
    async function read(): Promise<Consent | null> {
      if (life.signal.aborted || busy) return null;
      clearTimeout(again);
      const mine = ++turn;
      const now = await readConsent(consent, scope).catch(() => null);
      if (life.signal.aborted || mine !== turn) return null;
      if (now) seen = now;
      failed = !now ? "look" : failed === "look" ? null : failed;
      draw();
      later();
      return now;
    }
    /** An open yes is used by the run or runs out; every other state changes only here. */
    function later() {
      clearTimeout(again);
      if (seen && isOpen() && !life.signal.aborted) again = setTimeout(() => void read(), Math.min(300_000, Math.max(5_000, seen.expiresAtMs - Date.now())) + 1_000);
    }
    async function answer() {
      if (busy) return;
      failed = null;
      // Nobody can answer before they know how it stands: this press only looks again.
      if (!seen) return void read();
      const before = seen, allow = !isOpen();
      busy = true;
      turn++;
      draw();
      const next = await answerConsent(consent, scope, before, allow).catch(() => null); // may be lost and the choice still made: looked at below
      busy = false;
      if (life.signal.aborted) return;
      if (next) seen = next;
      else {
        const now = await read();
        // A yes that was used at once did go through as well.
        const through = now && (now.state === (allow ? "ACCEPT" : "REVOKE") || (allow && now.state === "USED" && now.revision !== before.revision));
        if (now && !through) failed = stateOf(now);
      }
      if (life.signal.aborted) return;
      draw();
      later();
    }
    // Only a press of a person is an answer, and only on the button they saw there.
    button.addEventListener("click", e => {
      if (!e.isTrusted || performance.now() - turnedAt < QUIET_MS || (e.detail && performance.now() - Math.max(movedAt, shiftedAt) < SETTLE_MS)) return;
      void answer();
    });
    button.addEventListener("keydown", e => { if (e.repeat) e.preventDefault(); }); // a held key is one press
    void read();
    return { row, stop: () => clearTimeout(again), moved: () => { if (isOpen()) void read(); } };
  }

  function show(asks: Ask[]) {
    const held = holds();
    const next: typeof questions = new Map();
    for (const ask of asks) next.set(ask.name, questions.get(ask.name) ?? question(ask));
    for (const [name, old] of questions) if (!next.has(name)) old.stop();
    const same = [...next.keys()].join() === [...questions.keys()].join();
    questions = next;
    if (!same) {
      list.replaceChildren(...[...next.values()].map(q => q.row));
      moved();
      if (root.parentElement) around?.observe(root.parentElement);
    }
    root.hidden = !next.size;
    if (held && root.hidden) d.leave?.();
    else if (held && !holds()) root.focus();
  }

  async function look(): Promise<void> {
    let wait = POLL_MS;
    try {
      if (!document.hidden) {
        const run = runMemoryState(await request(`/runs/${encodeURIComponent(runId)}`));
        if (run.runId !== runId || !run.companyId || run.companyId !== (d.companyId ?? run.companyId) || (companyId && run.companyId !== companyId)) return dispose();
        // Nothing is kept for a run that is over.
        if (run.status === "COMPLETED" || run.status === "CANCELLED") return dispose();
        companyId = run.companyId;
        if (run.status !== asked) {
          const asks = parseMemoryAsks(await request(`/memory/options?companyId=${encodeURIComponent(companyId)}&runId=${encodeURIComponent(runId)}`), companyId);
          if (!asks) return dispose();
          asked = run.status;
          show(asks);
        }
        if (run.status === "FAILED" || !questions.size) wait = SLOW_POLL_MS;
        refused.hidden = !run.refused;
        if (mark !== undefined && mark !== run.mark) for (const q of questions.values()) q.moved();
        mark = run.mark;
      }
    } catch (error) {
      if (final(error)) return dispose();
    }
    if (!life.signal.aborted) timer = setTimeout(() => void look(), wait);
  }
  void look();
  return { element: root, dispose };
}
