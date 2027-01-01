import { runSpend } from "./runSpend";
import { saidHandoff, wholeText } from "./refusal";
import { runReceiptExtras } from "./receiptCoverage";
import { chatLabels } from "./run-chat";
import { formatUsd, getLocale } from "./i18n";
import { blockedKey } from "./approval-open";
import { contentCut, controlNotice, controlQuestion, isOutside, jobName, noticeOf, outsideAsk, questionOf, readingLines, pausedReason } from "./approval-reading";
import { SCHEDULE_LOCATION } from "./scheduleDisclosure";
import { chatPanel } from "./run-chat-ui";
/** Minimal jobs inbox panel (BRA-P0-04i). With the inbox disabled only the on-demand chat picker is used. */
import type { Config } from "./config";
import type { Translator } from "./i18n";
import { INBOX_BUCKETS } from "./jobTypes";
import { approvalFingerprint, createDecider, createNotifier, loadBuckets, type PlatformApproval } from "./inbox";
import { isMakeReplay, needsStopReason } from "./external-automation";
import { playbooksEnabled } from "./playbooks";
import { mountPlaybooks } from "./playbooks-view";
import { observedSources, runSourceEnabled } from "./run-attribution";
import { evidenceText, readEvidence } from "./server-evidence";
import { approvalAdviceText, parseApprovalAdvice } from "./approval-advice";
import { ApiError, apiFetch, getApprovalAdvice, getRunReceipt, listApprovals, listRuns, captureSession, isCurrentSession } from "./client";

const REFRESH_TIMEOUT_MS = 15_000;
const SETTLE_MS = 800;
const POLL_MS = 30_000;
/** An answer about the place of work is a picture of one moment. */
const PLACE_MS = 60_000;

export interface InboxHandle { open(): void; dispose(): void }

let active: InboxHandle | null = null;
/** Dispose the current mount (workspace teardown / sign-out). Safe to call repeatedly. */
export function disposeActiveInbox(): void {
  const a = active;
  active = null;
  a?.dispose();
}

/** `contain` is the dialog helper of ui.ts: Tab stays inside, Escape closes, the keyboard goes back. */
export function mountInbox(host: HTMLElement, cfg: Config, t: Translator, save?: (c: Config) => void | Promise<void>, chatOnly = false,
  contain?: (card: HTMLElement, dismiss: () => void) => () => void): InboxHandle {
  disposeActiveInbox(); // single instance: a re-render must not leave the old poller running
  const owner = captureSession(cfg);
  const labels = chatLabels(getLocale());
  const heading = chatOnly ? t("chat.myMessages") : t("inbox.title");
  let picker: AbortController | undefined;
  const decider = chatOnly ? null : createDecider({ cfg, save });
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let evidenceRows = new Map<string, HTMLElement>();

  const panel = document.createElement("div");
  panel.className = "inbox-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", heading);
  panel.style.cssText = "display:none;position:fixed;inset:10% 15%;overflow:auto;background:var(--surface-card);color:var(--text-1);padding:16px;z-index:50";

  // Persistent nodes: header (with Close) and message line live outside the re-drawn body.
  const head = document.createElement("div");
  const title = document.createElement("h2");
  title.textContent = heading;
  title.tabIndex = -1; // where the keyboard goes when a decision was the last one
  const chatHost = document.createElement("div");
  const chat = chatPanel(chatHost, cfg, save);
  // EK1-08: build flag OFF, nothing mounts and nothing is sent.
  const playbooks = cfg.token && playbooksEnabled() ? mountPlaybooks({ t, cfg, save }) : undefined;
  const closeBtn = document.createElement("button");
  closeBtn.textContent = t("inbox.close");
  // The page behind takes no press while the dialog is open, and a stray one there loses no typed words.
  const backdrop = document.createElement("div");
  backdrop.className = "sheet-backdrop";
  backdrop.style.zIndex = "49"; // right under the panel
  let release: (() => void) | undefined;
  const letGo = () => {
    backdrop.remove();
    panel.removeEventListener?.("keydown", onEscape, true);
    document.removeEventListener?.("keydown", onLostKey, true);
    release?.(); release = undefined;
  };
  function hide() {
    panel.style.display = "none";
    letGo();
  }
  function close() {
    picker?.abort(); chat.close(); playbooks?.close();
    hide();
  }
  /**
   * Escape ends what was opened last inside, and only that. It drops nothing that was written:
   * with a text open, the dialog only goes out of sight.
   */
  function dismiss() {
    const messagesAt = chat.openedAt();
    // Messages opened after the list or the cost question end before them.
    if (messagesAt > (playbooks?.openedAt() ?? 0) || !playbooks?.back()) {
      if (chatHost.querySelector?.("textarea")) return hide();
      if (!messagesAt) return close();
      chat.close();
    }
    if (!panel.contains?.(document.activeElement)) closeBtn.focus(); // what had the keyboard is gone
  }
  /**
   * A pressed Escape is decided here, before anything inside can take it (capture): what is on top ends
   * first, wherever the keyboard is. A key sent by code is meant for its target and passes.
   */
  function onEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing || event.isTrusted === false) return;
    event.preventDefault(); event.stopPropagation();
    dismiss();
  }
  /** A redraw can take away the control that has the keyboard: the keys then start at the page. */
  function onLostKey(event: KeyboardEvent) {
    if ((document.activeElement && document.activeElement !== document.body) || event.isComposing || event.isTrusted === false) return;
    if (document.querySelector?.(".approve-overlay")) return; // a question over the whole page is on top
    if (event.key !== "Escape" && event.key !== "Tab") return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === "Escape") dismiss(); else closeBtn.focus();
  }
  function hold() {
    if (release || !contain) return;
    host.append(backdrop);
    release = contain(panel, dismiss);
    panel.addEventListener("keydown", onEscape, true);
    document.addEventListener?.("keydown", onLostKey, true);
    closeBtn.focus();
  }
  closeBtn.addEventListener("click", close);
  head.append(title, ...(playbooks ? [playbooks.control] : []), closeBtn);
  const msg = document.createElement("div");
  msg.setAttribute("role", "status");
  const body = document.createElement("div");
  panel.append(head, msg, ...(playbooks ? [playbooks.root] : []), chatHost, body);
  host.append(panel);

  const notifier = chatOnly ? null : createNotifier(a => {
    try {
      const N = (globalThis as { Notification?: any }).Notification;
      if (N?.permission === "granted") new N(t("inbox.pending"), { body: controlNotice(a, t) ?? noticeOf(a, t) });
    } catch { /* notification is best-effort */ }
  });

  // Fetch only on request, including in the default (picker-only) inbox.
  let spendRows = new Map<string, HTMLElement>();
  const readers = new Map<string, ReturnType<typeof runSpend>>();
  function spendControl(id: string) {
    const control = document.createElement("div");
    const button = document.createElement("button");
    button.textContent = t("inbox.runSpend");
    const detail = document.createElement("div");
    detail.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
    detail.setAttribute("role", "status");
    button.addEventListener("click", async () => {
      detail.textContent = "";
      detail.style.direction = "ltr"; // names, numbers and arrows; a sentence of ours follows the page
      if (disposed || !isCurrentSession(cfg, owner) || !cfg.token || !id || id === "." || id === "..") return;
      button.disabled = true;
      const read = readers.get(id) ?? runSpend(id);
      readers.set(id, read);
      let text: string | null = null;
      let extras = "";
      try {
        const data = await apiFetch(`/runs/${encodeURIComponent(id)}`, {
          cfg, save, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
        });
        if (!disposed && isCurrentSession(cfg, owner)) { text = read(data); if (text !== null) extras = runReceiptExtras(id, data, t); }
      } catch { /* No fallback to estimated run or step costs. */ }
      if (text === null) detail.style.direction = "";
      if (!disposed && isCurrentSession(cfg, owner)) detail.textContent = [text ?? t("receipt.failed"), extras].filter(Boolean).join("\n");
      button.disabled = false;
    });
    control.append(button, detail);
    return control;
  }

  // ONY-07: read only on request; never enables, blocks or sends a decision. Kept across polls while the same card is shown.
  let adviceRows = new Map<string, { control: HTMLElement; forget(): void }>();
  function adviceControl(id: string) {
    const control = document.createElement("div");
    const button = document.createElement("button");
    button.textContent = t("advice.read");
    const detail = document.createElement("div");
    detail.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
    detail.setAttribute("role", "status");
    let reading = 0;
    button.addEventListener("click", async () => {
      if (disposed || !isCurrentSession(cfg, owner)) return;
      const mine = ++reading;
      button.disabled = true;
      detail.textContent = "…";
      let text = t("advice.none");
      try {
        const advice = parseApprovalAdvice(id, await getApprovalAdvice(cfg, id, { save, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) }));
        // The time of the reading stands first: the numbers move on while the card waits.
        if (advice) text = new Intl.DateTimeFormat(getLocale(), { timeStyle: "short" }).format(new Date()) + " · " + approvalAdviceText(advice, t);
      } catch (error) { // Off, gone, forbidden or offline: no advice; the decision buttons stay as they are.
        // The server offers none for this card (404): the button goes until the inbox is opened again.
        if (error instanceof ApiError && error.status === 404) button.remove();
      }
      if (disposed || mine !== reading) return;
      detail.textContent = isCurrentSession(cfg, owner) ? text : "";
      button.disabled = false;
    });
    control.append(button, detail);
    return { control, forget() { reading += 1; detail.textContent = ""; button.disabled = false; } };
  }

  // OTO-03: a stop needs written words. The field outlives the redraws of the poll for as long as the question waits.
  let reasonRows = new Map<string, HTMLInputElement>();
  /** The decision buttons on the screen, by card and decision: a redraw gives the keyboard back to the same one only. */
  let decisions = new Map<string, HTMLButtonElement>();
  /** What the waiting questions are called on the screen. */
  let questions: HTMLElement[] = [];
  let questionCards: string[] = [];
  let drawn: string[] = []; // what stands above and between the buttons, in order
  let movedAt = -Infinity;
  // A message, a cost or a proof that arrives late moves the buttons as well, without a new list.
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { movedAt = performance.now(); });
  for (const part of [head, msg, chatHost, body, ...(playbooks ? [playbooks.root] : [])]) sizes?.observe(part);
  function wordsField(key: "inbox.stopReason" | "inbox.answer", max: number) {
    const field = document.createElement("input");
    field.type = "text";
    field.maxLength = max;
    field.placeholder = t(key);
    field.setAttribute("aria-label", t(key));
    return field;
  }

  // MOB-04: a list row says "server" or "computer" and nothing else; it never names the computer. The line goes with its age.
  let places: HTMLElement[] = [];
  let placeTimer: ReturnType<typeof setTimeout> | undefined;
  let placesAsked = 0;
  const dropPlaces = () => { for (const line of places) line.remove(); places = []; };
  function agePlaces(asked: number) {
    clearTimeout(placeTimer);
    places = [];
    placesAsked = asked;
    if (SCHEDULE_LOCATION) placeTimer = setTimeout(dropPlaces, Math.max(0, asked + PLACE_MS - Date.now()));
  }
  function placeLine(run: { status: string; executionHost?: unknown }): HTMLElement[] {
    const host = run.executionHost;
    if (!SCHEDULE_LOCATION || run.status !== "RUNNING" || (host !== "server" && host !== "computer")) return [];
    const line = document.createElement("small");
    line.style.display = "block";
    line.textContent = `${t("inbox.place.label")}: ${t(`inbox.place.${host}`)}`;
    places.push(line);
    return [line];
  }

  /** The keyboard is somewhere: whoever went on meanwhile stays there. */
  const kept = () => {
    const at = document.activeElement;
    return !!at && at !== document.body && at.isConnected;
  };

  async function refresh(): Promise<void> {
    if (!decider || !notifier) return;
    if (disposed) return;
    let pending: PlatformApproval[] = [], more = false;
    let buckets;
    const asked = Date.now();
    if (asked - placesAsked >= PLACE_MS) dropPlaces(); // the timer can have slept with the computer
    try {
      const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
      const page = await listApprovals(cfg, { limit: 50 }, { save, signal });
      pending = page.items;
      more = !!page.nextCursor;
      buckets = await loadBuckets(cfg, { save, signal });
    } catch { if (!disposed) msg.textContent = t("inbox.offline"); return; }
    if (disposed) return;
    if (!isCurrentSession(cfg, owner)) return disposeActiveInbox();
    notifier.feed(pending);
    const typing = [...reasonRows.values()].find(f => f === document.activeElement);
    const held = [...decisions].find(([, b]) => b === document.activeElement)?.[0];
    const read = questions.findIndex(q => q === document.activeElement);
    const readCard = questionCards[read];
    decisions = new Map();
    questions = [];
    questionCards = [];
    agePlaces(asked);
    // Under the pointer another card may stand now: a press that was meant for the one before must not decide it.
    const places = [...[...buckets.working, ...buckets.needs_approval].map(r => r.id), ...pending.map(approvalFingerprint)];
    if (places.length > drawn.length || drawn.some((place, i) => places[i] !== place)) movedAt = performance.now(); // a first card pushes down what stood in its place
    drawn = places;
    body.replaceChildren(); // only the body is redrawn; Close + message line survive
    const nextReasons: typeof reasonRows = new Map();
    const nextSpend = new Map<string, HTMLElement>();
    const nextRows = new Map<string, HTMLElement>();
    const nextAdvice: typeof adviceRows = new Map();
    const showSources = runSourceEnabled();
    for (const b of INBOX_BUCKETS) {
      const sec = document.createElement("section");
      const h = document.createElement("h3");
      // A question counts, and a job that waits only when its question is not here already.
      const count = b === "needs_approval" ? pending.length + buckets[b].filter(r => !pending.some(p => p.runId === r.id)).length : buckets[b].length;
      h.textContent = `${t(`inbox.bucket.${b}`)} (${count}${buckets.more.has(b) || (b === "needs_approval" && more) ? "+" : ""})`;
      sec.append(h);
      for (const r of buckets[b]) {
        const row = document.createElement("div");
        row.textContent = jobName(r.pipeline?.name, t) ?? r.id;
        const key = JSON.stringify([r.id, r.state, r.status, r.resultStatus, r.startedAt, r.completedAt]);
        const spend = spendRows.get(key) ?? spendControl(r.id);
        nextSpend.set(key, spend);
        row.append(...placeLine(r), chat.trigger(r.id), spend, ...(playbooks?.saver(r) ?? []));
        if (showSources) {
          for (const label of observedSources(r.costAttribution, t)) {
            const detail = document.createElement("small");
            detail.style.display = "block";
            detail.textContent = label;
            row.append(detail);
          }
        }
        if (b === "done" || b === "stuck") {
          // Preserve pending reads and their target across polling only for the same attempt.
          const previous = evidenceRows.get(key);
          if (previous) {
            nextRows.set(key, previous);
            row.append(previous);
            sec.append(row);
            continue;
          }
          const evidence = document.createElement("div");
          nextRows.set(key, evidence);
          const button = document.createElement("button");
          button.textContent = t("inbox.evidence");
          const detail = document.createElement("div");
          detail.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
          detail.setAttribute("role", "status");
          detail.textContent = t(r.resultStatus === "UNVERIFIED" ? "inbox.unverified" : "inbox.unchecked");
          button.addEventListener("click", async () => {
            button.disabled = true;
            detail.textContent = "…";
            const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
            const [report, why] = await Promise.all([
              readEvidence(r.id, part => part === "receipt"
                ? getRunReceipt(cfg, r.id, { save, signal })
                : apiFetch(`/runs/${encodeURIComponent(r.id)}/evidence`, { cfg, save, signal }), r),
              // Only the run's own detail names what a paused run waits for. No answer: no reason is shown.
              r.status === "PAUSED"
                ? apiFetch(`/runs/${encodeURIComponent(r.id)}`, { cfg, save, signal }).then(data => pausedReason(data, t), () => null)
                : null,
            ]);
            if (disposed) return;
            detail.textContent = [why, evidenceText(report)].filter(Boolean).join("\n");
            button.disabled = false;
          });
          evidence.append(button, detail);
          row.append(evidence);
        }
        sec.append(row);
      }
      if (b === "needs_approval") {
        for (const a of pending) {
          const row = document.createElement("div");
          row.style.cssText = "margin-block:0 20px"; // the buttons of one card do not touch the next card
          const label = document.createElement("span");
          label.textContent = controlQuestion(a, t) ?? questionOf(a, t);
          label.tabIndex = -1;
          const card = approvalFingerprint(a);
          questions.push(label);
          questionCards.push(card);
          row.append(label);
          const cut = contentCut(a), why = decider.onlyNo(a.id) ?? (a.siteQuestion ? blockedKey(a.siteQuestion.mine === true ? "other_device" : "not_yours") : null);
          for (const line of readingLines(a, t, formatUsd)) {
            const detail = document.createElement("div");
            detail.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
            detail.setAttribute("dir", "auto");
            detail.textContent = line;
            row.append(detail);
          }
          const ask = outsideAsk(a);
          if (ask) { // foreign text, whole, in a box of its own: plain, nothing in it can be pressed
            const words = document.createElement("blockquote");
            words.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:isolate;border:1px dashed currentColor;padding:8px;margin:8px 0";
            words.setAttribute("dir", "auto");
            words.setAttribute("aria-label", t("inbox.outside.words"));
            words.textContent = ask.words;
            row.append(words);
          }
          if (why) {
            const only = document.createElement("div");
            only.textContent = t(why);
            row.append(only);
          }
          const reason = cut || why ? null : needsStopReason(a) ? reasonRows.get(a.id) ?? wordsField("inbox.stopReason", 500)
            : a.type === "INPUT" ? reasonRows.get(a.id) ?? wordsField("inbox.answer", 4000) : null;
          if (reason) { nextReasons.set(a.id, reason); row.append(reason); }
          if (isMakeReplay(a)) {
            const hint = document.createElement("small");
            hint.style.display = "block";
            hint.textContent = t("inbox.makeReplay");
            row.append(hint);
          }
          for (const [text, d] of [[t("inbox.approve"), "APPROVED"], [t("inbox.reject"), "REJECTED"]] as const) {
            if ((cut || why) && d === "APPROVED") continue; // only the beginning is here, or the platform takes no yes
            const btn = document.createElement("button");
            btn.textContent = text;
            decisions.set(JSON.stringify([card, d]), btn);
            btn.addEventListener("click", async (press?: MouseEvent) => {
              if (press?.detail && performance.now() - movedAt < SETTLE_MS) return; // detail 0: the keyboard, which follows its card
              const keyboard = document.activeElement === btn; // some engines take it away once the button is disabled
              btn.disabled = true;
              const o = await decider.decide(a, d, d === "APPROVED" && reason ? reason.value : undefined);
              if (disposed) return;
              for (const shown of adviceRows.values()) shown.forget(); // a decision moves the budget and the month: no older reading stays beside another card
              if (o.ok) msg.textContent = o.handoff ? wholeText(saidHandoff(o.handoff.error, o.handoff.errorReason, t)) : "";
              else if (o.reason === "withdrawn") { btn.disabled = false; return; } // rejected meanwhile: the rejection says how it ended
              else msg.textContent = t(o.reason === "look" ? o.say : o.reason === "onlyNo" ? "inbox.outside.onlyNo" : `inbox.${o.reason}`);
              if (!o.ok && (o.reason === "reasonNeeded" || o.reason === "answerNeeded")) reason?.focus();
              const again = !o.ok && (o.reason === "reasonNeeded" || o.reason === "answerNeeded" || o.reason === "offline" || o.reason === "error" || o.reason === "notWaiting" || o.reason === "rulesUnread" || o.reason === "seat");
              if (again) {
                btn.disabled = false;
                if (keyboard && !kept()) decisions.get(JSON.stringify([card, d]))?.focus(); // perhaps drawn again meanwhile
              } else {
                const keep = msg.textContent;
                await refresh();
                if (keep) msg.textContent = keep; // message is set AFTER the redraw
                // To the next question, never to its button: a second press must not decide something unread.
                if (keyboard && !disposed && !kept()) (questions[0] ?? title).focus();
              }
            });
            row.append(btn);
          }
          if (!isOutside(a)) { // no call of ours follows an outside ask, so there is nothing to read about one
            const advice = adviceRows.get(card) ?? adviceControl(a.id);
            nextAdvice.set(card, advice);
            row.append(advice.control);
          }
          sec.append(row);
        }
      } else if (!buckets[b].length) {
        const e = document.createElement("div");
        e.textContent = t("inbox.empty");
        sec.append(e);
      }
      body.append(sec);
    }
    spendRows = nextSpend;
    evidenceRows = nextRows;
    adviceRows = nextAdvice;
    reasonRows = nextReasons;
    if (typing && [...reasonRows.values()].includes(typing)) typing.focus();
    else if (held) (decisions.get(held) ?? questions[0] ?? title).focus();
    else if (read >= 0) (questions[questionCards.indexOf(readCard)] ?? questions[0] ?? title).focus();
  }

  async function pickRun(cursor?: string) {
    if (disposed || !cfg.token || !isCurrentSession(cfg, owner)) return;
    picker?.abort();
    const controller = picker = new AbortController();
    body.replaceChildren();
    msg.textContent = "…";
    const asked = Date.now();
    try {
      const page = await listRuns(cfg, { cursor, limit: 25 }, {
        save, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]),
      });
      if (controller.signal.aborted || !isCurrentSession(cfg, owner)) return;
      agePlaces(asked);
      msg.textContent = page.items.length ? "" : labels.empty;
      for (const run of page.items) {
        const row = document.createElement("div");
        row.textContent = [jobName(run.pipeline?.name, t), run.id].filter(Boolean).join(" · ");
        row.append(...placeLine(run), chat.trigger(run.id), spendControl(run.id), ...(playbooks?.saver(run) ?? []));
        body.append(row);
      }
      if (page.nextCursor) {
        const next = document.createElement("button");
        next.textContent = labels.next;
        next.addEventListener("click", () => void pickRun(page.nextCursor ?? undefined));
        body.append(next);
      }
    } catch {
      if (!controller.signal.aborted) msg.textContent = labels.failed;
    }
  }

  const handle: InboxHandle = {
    open() {
      if (disposed) return;
      if (chatOnly && panel.style.display === "block") return;
      panel.style.display = "block";
      hold();
      void playbooks?.probe();
      if (chatOnly) return void pickRun();
      msg.textContent = "";
      adviceRows.clear();
      decider?.askAgain();
      void refresh();
      timer ??= setInterval(() => { if (panel.style.display !== "none") void refresh(); }, POLL_MS);
    },
    dispose() {
      disposed = true;
      picker?.abort();
      chat.close();
      playbooks?.dispose();
      spendRows.clear();
      readers.clear();
      evidenceRows.clear();
      adviceRows.clear();
      reasonRows.clear();
      clearTimeout(placeTimer);
      sizes?.disconnect();
      if (timer) clearInterval(timer);
      timer = undefined;
      letGo();
      panel.remove();
      if (active === handle) active = null;
    },
  };
  active = handle;
  return handle;
}
