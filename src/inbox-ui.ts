import { chatPanel } from "./run-chat-ui";
/** Minimal jobs inbox panel (BRA-P0-04i). Mounted only when the flag is on. No visual polish. */
import type { Config } from "./config";
import type { Translator } from "./i18n";
import { INBOX_BUCKETS } from "./jobTypes";
import { createDecider, createNotifier, loadBuckets, type PlatformApproval } from "./inbox";
import { observedSources, runSourceEnabled } from "./run-attribution";
import { evidenceText, readEvidence } from "./server-evidence";
import { apiFetch, getRunReceipt, listApprovals } from "./client";

const REFRESH_TIMEOUT_MS = 15_000;
const POLL_MS = 30_000;

export interface InboxHandle { open(): void; dispose(): void }

let active: InboxHandle | null = null;
/** Dispose the current mount (workspace teardown / sign-out). Safe to call repeatedly. */
export function disposeActiveInbox(): void {
  const a = active;
  active = null;
  a?.dispose();
}

export function mountInbox(host: HTMLElement, cfg: Config, t: Translator, save?: (c: Config) => void | Promise<void>): InboxHandle {
  disposeActiveInbox(); // single instance: a re-render must not leave the old poller running
  const decider = createDecider({ cfg, save });
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let evidenceRows = new Map<string, HTMLElement>();

  const panel = document.createElement("div");
  panel.className = "inbox-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", t("inbox.title"));
  panel.style.cssText = "display:none;position:fixed;inset:10% 15%;overflow:auto;background:#111;color:#eee;padding:16px;z-index:50";

  // Persistent nodes: header (with Close) and message line live outside the re-drawn body.
  const head = document.createElement("div");
  const title = document.createElement("h2");
  title.textContent = t("inbox.title");
  const chatHost = document.createElement("div");
  const chat = chatPanel(chatHost, cfg, save);
  const closeBtn = document.createElement("button");
  closeBtn.textContent = t("inbox.close");
  closeBtn.addEventListener("click", () => { chat.close(); panel.style.display = "none"; });
  head.append(title, closeBtn);
  const msg = document.createElement("div");
  msg.setAttribute("role", "status");
  const body = document.createElement("div");
  panel.append(head, msg, chatHost, body);
  host.append(panel);

  const notifier = createNotifier(a => {
    try {
      const N = (globalThis as { Notification?: any }).Notification;
      if (N?.permission === "granted") new N(t("inbox.pending"), { body: a.description ?? a.id });
    } catch { /* notification is best-effort */ }
  });

  async function refresh(): Promise<void> {
    if (disposed) return;
    let pending: PlatformApproval[] = [];
    let buckets;
    try {
      const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
      pending = (await listApprovals(cfg, { limit: 50 }, { save, signal })).items;
      buckets = await loadBuckets(cfg, { save, signal });
    } catch { if (!disposed) msg.textContent = t("inbox.offline"); return; }
    if (disposed) return;
    notifier.feed(pending);
    body.replaceChildren(); // only the body is redrawn; Close + message line survive
    const nextRows = new Map<string, HTMLElement>();
    const showSources = runSourceEnabled();
    for (const b of INBOX_BUCKETS) {
      const sec = document.createElement("section");
      const h = document.createElement("h3");
      h.textContent = `${t(`inbox.bucket.${b}`)} (${buckets[b].length})`;
      sec.append(h);
      for (const r of buckets[b]) {
        const row = document.createElement("div");
        row.textContent = r.pipeline?.name ?? r.id;
        row.append(chat.trigger(r.id));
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
          const key = JSON.stringify([r.id, r.state, r.status, r.resultStatus, r.startedAt, r.completedAt]);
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
            const report = await readEvidence(r.id, part => part === "receipt"
              ? getRunReceipt(cfg, r.id, { save, signal })
              : apiFetch(`/runs/${encodeURIComponent(r.id)}/evidence`, { cfg, save, signal }), r);
            if (disposed) return;
            detail.textContent = evidenceText(report);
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
          const label = document.createElement("span");
          label.textContent = a.description ?? a.id;
          row.append(label);
          for (const [text, d] of [[t("inbox.approve"), "APPROVED"], [t("inbox.reject"), "REJECTED"]] as const) {
            const btn = document.createElement("button");
            btn.textContent = text;
            btn.addEventListener("click", async () => {
              btn.disabled = true;
              const o = await decider.decide(a, d);
              if (disposed) return;
              if (o.ok) msg.textContent = "";
              else { msg.textContent = t(`inbox.${o.reason}`); if (o.reason === "offline" || o.reason === "error") btn.disabled = false; }
              if (o.ok || (o.reason !== "offline" && o.reason !== "error")) {
                const keep = msg.textContent;
                await refresh();
                if (keep) msg.textContent = keep; // message is set AFTER the redraw
              }
            });
            row.append(btn);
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
    evidenceRows = nextRows;
  }

  const handle: InboxHandle = {
    open() {
      if (disposed) return;
      panel.style.display = "block";
      msg.textContent = "";
      void refresh();
      timer ??= setInterval(() => { if (panel.style.display !== "none") void refresh(); }, POLL_MS);
    },
    dispose() {
      disposed = true;
      chat.close();
      evidenceRows.clear();
      if (timer) clearInterval(timer);
      timer = undefined;
      panel.remove();
      if (active === handle) active = null;
    },
  };
  active = handle;
  return handle;
}
