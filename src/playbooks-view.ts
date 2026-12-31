// EK1-08: the "Playbooks" part of the jobs panel: the list with a start button, and "Save as playbook" on a finished run.
import { captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import type { Translator } from "./i18n";
import { openMemoryAsk, type MemoryAsk } from "./memory-ask";
import { memoryAskOn } from "./memory-consent";
import { blockedKey, capLines, listPlaybooks, savePlaybook, type Playbook } from "./playbooks";
import { startRunWithConsent } from "./run-cost-consent";
import { nextOpening } from "./run-chat-ui";
import { askRunCostConsent, refusalText } from "./run-cost-consent-ui";

const TIMEOUT_MS = 15_000;

export function mountPlaybooks(d: {
  t: Translator; cfg: Config; save?: (c: Config) => void | Promise<void>; fetchImpl?: (url: string, init?: any) => Promise<any>;
}) {
  const { t, cfg } = d;
  const owner = captureSession(cfg);
  const root = document.createElement("div");
  const control = document.createElement("span");
  const stop = new AbortController();
  /** Known only after the server answered; until then nothing is shown. */
  let offered = false;
  let asked = false;
  let starting = false;
  /** Only the list opened last may draw. */
  let view = 0;
  let opened = false;
  /** When the list and the cost question were opened (nextOpening). */
  let listAt = 0;
  let askedAt = 0;
  /** The result of a start that came while the list was closed: shown at the next opening. */
  let missed = "";
  /** SOH-06: whether the run started last may remember something; kept across a new reading of the list. */
  let memory: MemoryAsk | null = null;
  /** In a long list the question stands below the screen: a sign beside the Start button of the run it asks about says so.
   *  It shares the button's line and never wraps, so it moves nothing when it comes or goes. */
  const sign = document.createElement("small");
  sign.className = "playbook-asks";
  sign.textContent = `\u2193 ${t("memoryAsk.title")}`;
  sign.title = t("memoryAsk.title");
  sign.hidden = true;
  let signFor = "";
  let asking = false;
  let inView = false;
  let watching: IntersectionObserver | undefined;
  const drawSign = () => { sign.hidden = !asking || inView; };
  const savers = new Map<string, HTMLElement>();
  const live = () => !stop.signal.aborted && isCurrentSession(cfg, owner);
  const net = () => ({ cfg, save: d.save, fetchImpl: d.fetchImpl, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
  const text = (tag: "p" | "h3" | "small", value: string) => {
    const n = document.createElement(tag);
    n.style.cssText = "display:block;overflow-wrap:anywhere";
    n.textContent = value;
    return n;
  };
  const button = (label: string, click: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", click);
    return b;
  };
  /** Ends an open cost question as "no": without its dialog nobody could answer it. */
  const endQuestion = () => { root.querySelector("[role=dialog]")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); };
  function close() {
    view++;
    opened = false;
    endQuestion();
    memory?.dispose();
    memory = null;
    watching?.disconnect();
    root.replaceChildren();
  }

  /** When the newest thing open here was opened; 0: nothing is open. */
  function openedAt() {
    return root.querySelector("[role=dialog]") ? askedAt : opened ? listAt : 0;
  }

  /** Escape: ends what was opened last here, the question before the list. False: nothing is open. */
  function back() {
    if (root.querySelector("[role=dialog]")) endQuestion();
    else if (opened) close();
    else return false;
    return true;
  }

  async function show(note = missed) {
    if (!live()) return;
    const mine = ++view;
    opened = true;
    missed = "";
    endQuestion();
    const shown = () => live() && mine === view;
    const status = text("p", "…");
    status.setAttribute("role", "status");
    const rows = document.createElement("div");
    root.replaceChildren(text("h3", t("playbook.title")), text("p", t("playbook.note")), button(t("inbox.close"), close), status, rows, ...(memory ? [memory.element] : []));
    const load = async (cursor?: string) => {
      status.textContent = "…";
      try {
        const got = await listPlaybooks(net(), cursor);
        if (!shown()) return;
        status.textContent = note || (got?.items.length || cursor ? "" : t("playbook.empty"));
        for (const p of got?.items ?? []) rows.append(row(p, status, shown));
        const next = got?.nextCursor;
        if (next) {
          const b = button(t("playbook.more"), () => { b.remove(); note = ""; void load(next); });
          rows.append(b);
        }
      } catch {
        if (!shown()) return;
        status.textContent = [note, t("playbook.loadFailed")].filter(Boolean).join(" ");
        const again = button(t("chat.retry"), () => { again.remove(); void load(cursor); });
        rows.append(again);
      }
    };
    await load();
  }

  /** Null without its flag. It stands under the list, so that no start button moves. The closed list asks nothing: the run stands under "My messages". */
  function askMemory(runId: unknown, playbook: string, start: HTMLElement) {
    if (typeof runId !== "string" || !runId) return;
    memory = openMemoryAsk({ t, cfg, save: d.save, fetchImpl: d.fetchImpl, runId, alive: live, instead: memory,
      asking: open => { asking = open; drawSign(); } });
    if (!memory) return;
    root.append(memory.element);
    // Only now: a start that was refused or cancelled leaves the sign with the run that is asked about.
    signFor = playbook;
    start.after(sign);
    watching?.disconnect();
    if (typeof IntersectionObserver === "undefined") return;
    watching = new IntersectionObserver(seen => { inView = seen[seen.length - 1]!.isIntersecting; drawSign(); });
    watching.observe(memory.element);
  }

  function row(p: Playbook, status: HTMLElement, shown: () => boolean) {
    const box = document.createElement("div");
    box.append(text("p", p.name), text("small", [t("playbook.steps", { value: p.stepCount }), ...capLines(p.cap, t)].join(" · ")));
    if (p.imported) box.append(text("small", t("playbook.imported")));
    if (p.refusal) {
      box.append(text("small", t(blockedKey(p.refusal))));
      return box;
    }
    const start = button(t("playbook.start"), async () => {
      if (starting || !shown()) return;
      starting = start.disabled = true;
      status.textContent = "…";
      const out = await startRunWithConsent({
        cfg, save: d.save, fetchImpl: d.fetchImpl, signal: stop.signal, pipelineId: p.id,
        ask: (_view, offer) => { askedAt = nextOpening(); return askRunCostConsent(root, offer, t); },
      });
      starting = start.disabled = false;
      if (!live()) return;
      if (out.status === "started" && opened) askMemory((out.run as { id?: unknown } | null)?.id, p.id, start);
      const refusedByServer = out.status === "failed" && out.httpStatus >= 400 && out.httpStatus < 500;
      const message = out.status === "started" ? t("playbook.started")
        : out.status === "declined" ? ""
        : out.status === "refused" ? refusalText(out.reason, t)
        : out.status === "reoffer" ? refusalText("stale", t)
        : t(out.status === "failed" && !refusedByServer ? "runCost.failed" : "playbook.notStarted");
      // The person must learn of a started run, also when the list was opened again or closed meanwhile.
      if (!opened) missed = message;
      // Not started: the fresh list says what can still be started.
      else if (!shown() || out.status === "failed" || out.status === "quote-failed") await show(message);
      else status.textContent = message;
    });
    start.disabled = starting;
    if (!memoryAskOn()) box.append(start);
    else {
      const line = document.createElement("div");
      line.className = "playbook-line";
      line.append(start, ...(signFor === p.id ? [sign] : []));
      box.append(line);
    }
    return box;
  }

  return {
    root, control, close, back, openedAt,
    /** Asks whether the server offers playbooks, then shows the entry points. */
    async probe() {
      if (asked || !live()) return;
      asked = true;
      try { offered = (await listPlaybooks(net())) !== null; } catch { asked = false; } // no answer: asked again at the next opening
      if (!offered || !live()) return;
      control.append(button(t("playbook.title"), () => { listAt = nextOpening(); void show(); }));
      for (const s of savers.values()) s.hidden = false;
    },
    /** "Save as playbook" of a finished run; the same control across redraws, hidden until the server offers it. */
    saver(run: { id: string; status: string }): HTMLElement[] {
      if (run.status !== "COMPLETED") return [];
      const known = savers.get(run.id);
      if (known) return [known];
      const box = document.createElement("div");
      box.hidden = !offered;
      const status = text("small", "");
      status.setAttribute("role", "status");
      const b = button(t("playbook.save"), async () => {
        if (b.disabled || !live()) return;
        b.disabled = true;
        status.textContent = "…";
        const res = await savePlaybook(net(), run.id);
        if (!live()) return;
        status.textContent = t(res.key);
        b.disabled = res.done;
      });
      box.append(b, status);
      savers.set(run.id, box);
      return [box];
    },
    dispose() {
      stop.abort();
      close();
      savers.clear();
      control.replaceChildren();
    },
  };
}
