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
  /** The question this one takes the place of: a new run was started. It is ended here, also without the flag. */
  instead?: MemoryAsk | null;
  /** Told whenever the box is drawn: whether it asks something now. */
  asking?: (open: boolean) => void;
}
/** Only the caller takes a shown question away (dispose); by itself it never makes the page shorter. */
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

/** To the fraction of a pixel, and as it was laid out: a rounded one would still move the page. */
const heightOf = (n: HTMLElement) => Number.parseFloat(getComputedStyle(n).height) || 0;

/** Null without the flag: the caller then shows what it always did. */
export function openMemoryAsk(d: MemoryAskDeps): MemoryAsk | null {
  const height = d.instead ? heightOf(d.instead.element) : 0; // 0: it was never shown
  d.instead?.dispose();
  if (!memoryAskOn()) return null;
  const { t, cfg, runId } = d;
  const owner = captureSession(cfg);
  const life = new AbortController();
  const number = ++made;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let companyId = "";
  let asked: string | undefined; // the status of the run the shown questions belong to
  let mark: string | undefined;
  let movedAt = -Infinity; // when this section came, changed or went: what stands beside it may have moved as well
  let shiftedAt = -Infinity; // when something beside it did, and moved this section
  let settled: ReturnType<typeof setTimeout> | undefined;
  let known = false; // whether anything is asked about this run
  let heldBack = false; // an agent of it wanted to keep something without a yes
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
  const help = make("p", "company-sub", t("memoryAsk.help"));
  const over = make("p", "company-sub"); over.setAttribute("role", "status");
  root.append(title, over, help, refused, list);
  const watch = (run: () => void) => typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
  let tall = 0;
  /** What was shown once keeps its height, or a page scrolled to its end would slide down under the pointer. */
  const keep = (px: number) => { if (px > tall) root.style.minHeight = `${tall = px}px`; };
  const own = watch(() => { keep(heightOf(root)); moved(); }), around = watch(() => { shiftedAt = performance.now(); });
  own?.observe(root);
  around?.observe(list); // in a box that keeps its height a question can still move the next one
  const gone = make("span"); // keeps the place of the section for as long as presses beside it are held back
  gone.hidden = true;
  /** The second guard: what stands above or under the section takes no press of the pointer until it has settled. */
  function moved() {
    movedAt = performance.now();
    document.addEventListener("click", shield, true);
    clearTimeout(settled);
    settled = setTimeout(() => { gone.remove(); document.removeEventListener("click", shield, true); }, SETTLE_MS);
  }
  function shield(e: MouseEvent) {
    if (!e.isTrusted || !e.detail) return;
    const target = e.target as Element, place = root.isConnected ? root : gone;
    if (!place.parentElement?.parentElement?.contains(target) || place.contains(target) || target.closest(STOPS)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  const holds = () => !!document.activeElement && root.contains(document.activeElement);
  const current = () => !life.signal.aborted && isCurrentSession(cfg, owner) && (d.alive?.() ?? true);
  /** Nothing is asked any more. A box that was shown stays and says so, until its caller takes it away. */
  function end() {
    if (life.signal.aborted) return;
    life.abort();
    clearTimeout(timer);
    known = true;
    show([]);
    own?.disconnect();
    around?.disconnect();
    if (root.hidden) root.remove();
  }
  function dispose() {
    end();
    if (root.isConnected) { root.replaceWith(gone); moved(); }
  }
  /** Every request belongs to the sign-in and the screen the question was made for. */
  async function request(path: string, body?: object): Promise<unknown> {
    if (!current()) { end(); throw new Error("Inactive question"); }
    const answer = await apiFetch(path, { cfg, save: d.save, fetchImpl: d.fetchImpl, body, method: body ? "POST" : "GET",
      signal: AbortSignal.any([life.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    if (!current()) { end(); throw new Error("Inactive question"); }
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
    draw();
    if (held && !holds()) root.focus({ preventScroll: true });
  }
  function draw() {
    const open = questions.size > 0;
    if (open) root.hidden = false; // and never back: from here on only the words change
    help.hidden = list.hidden = !open;
    const said = open || !known ? "" : t("memoryAsk.over");
    if (over.textContent !== said) over.textContent = said; // read aloud once
    const told = open && heldBack;
    if (refused.hidden === told) moved(); // the questions under it move
    refused.hidden = !told;
    d.asking?.(open);
  }

  async function look(): Promise<void> {
    let wait = POLL_MS;
    try {
      if (!document.hidden) {
        const run = runMemoryState(await request(`/runs/${encodeURIComponent(runId)}`));
        if (run.runId !== runId || !run.companyId || run.companyId !== (d.companyId ?? run.companyId) || (companyId && run.companyId !== companyId)) return end();
        // Nothing is kept for a run that is over.
        if (run.status === "COMPLETED" || run.status === "CANCELLED") return end();
        companyId = run.companyId;
        heldBack = run.refused;
        if (run.status !== asked) {
          const asks = parseMemoryAsks(await request(`/memory/options?companyId=${encodeURIComponent(companyId)}&runId=${encodeURIComponent(runId)}`), companyId);
          if (!asks) return end();
          asked = run.status;
          known = true;
          show(asks);
        }
        if (run.status === "FAILED" || !questions.size) wait = SLOW_POLL_MS;
        draw();
        if (mark !== undefined && mark !== run.mark) for (const q of questions.values()) q.moved();
        mark = run.mark;
      }
    } catch (error) {
      if (final(error)) return end();
    }
    if (!life.signal.aborted) timer = setTimeout(() => void look(), wait);
  }
  if (height) { keep(height); root.hidden = false; draw(); } // the page stays as it is while the new run is looked at
  void look();
  return { element: root, dispose };
}
