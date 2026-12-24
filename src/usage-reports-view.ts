// MAL-01: the "reported calls" block of the Approvals settings page: calls that
// wait for a cost (one or many saved together), known costs to correct, and
// reports a cap turned away. Hidden until the server says this user is an
// administrator, asks only while the page is open, forgets everything on close.
import type { RequestOpts } from "./client";
import type { Config } from "./config";
import { getLocale } from "./i18n";
import { createUsageReports, MAX_SETTLEMENTS, typedMicros, usdOf, type ReportList, type ReportRow } from "./usage-reports";

type T = (key: string, vars?: Record<string, string | number>) => string;
/** Pages read by themselves while they hold nothing that waits; "Show more" goes on from there. */
const SETTLED_PAGES = 10;
const LISTS: ReportList[] = ["waiting", "known", "refused"];

/** `reason`: what this account had typed there when its session ended elsewhere; shown at the first opening. */
export function mountUsageReports(d: { t: T; cfg: Config; reason?: string; current: () => boolean; fetchImpl?: RequestOpts["fetchImpl"] }) {
  const { t } = d;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el("div", "sheet-sec usage-reports");
  root.hidden = true;
  let controller: AbortController | undefined;
  let given = d.reason ?? "";
  let field: HTMLInputElement | undefined;

  /** Leaving the page, sign-out or "Stop everything": late answers are dropped, nothing more is sent. */
  function close() {
    controller?.abort();
    controller = undefined;
    field = undefined;
    root.hidden = true;
    root.replaceChildren();
  }

  /** Idempotent while the page stays open. */
  function open() {
    if (controller || !d.current()) return;
    const mine = controller = new AbortController();
    const live = () => controller === mine && !mine.signal.aborted && d.current();
    const api = createUsageReports({ cfg: d.cfg, fetchImpl: d.fetchImpl, signal: mine.signal });
    void api.allowed().then(ok => { if (ok && live()) build(api, live); }, () => { /* not shown without a clear answer */ });
  }

  function build(api: ReturnType<typeof createUsageReports>, live: () => boolean) {
    type Entry = { row: ReportRow; input?: HTMLInputElement; now: HTMLElement; note: HTMLElement };
    let entries: Entry[] = [], next: string | null = null, busy = false;
    /** What the open question is about: exactly these amounts are sent, not what is typed meanwhile. */
    let asked: { entry: Entry; micros: string }[] = [];

    const head = el("div", "set-meta");
    head.append(el("b", "set-title", t("usageReport.title")), el("span", "set-sub", t("usageReport.note")));
    const which = el("select"); which.setAttribute("aria-label", t("usageReport.list"));
    for (const list of LISTS) { const o = el("option", undefined, t(`usageReport.list.${list}`)); o.value = list; which.append(o); }
    which.value = "waiting";
    const button = (label: string, run: () => void, cls = "set-btn") => {
      const b = el("button", cls, label); b.type = "button";
      b.addEventListener("click", () => { if (!busy && live()) run(); });
      b.addEventListener("keydown", e => { if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault(); });
      return b;
    };
    const reason = el("input", "key-input usage-reports-reason"); reason.type = "text"; reason.maxLength = 500; reason.autocomplete = "off";
    reason.placeholder = t("usageReport.reason"); reason.setAttribute("aria-label", t("usageReport.reason"));
    reason.value = given; given = ""; field = reason;
    const save = button(t("usageReport.save"), () => ask(), "set-btn primary");
    const again = button(t("scopeBudget.reload"), () => void load());
    const more = button(t("usageReport.more"), () => void load(next ?? undefined));
    const confirm = el("div", "scope-budgets-row"); confirm.setAttribute("role", "group");
    const confirmText = el("span", "set-sub");
    const confirmYes = button(t("usageReport.save"), () => void write());
    const confirmNo = button(t("panel.cancel"), () => { drop(); save.focus(); });
    confirm.append(confirmText, confirmYes, confirmNo);
    const list = el("div", "usage-reports-list"); list.setAttribute("role", "list"); list.tabIndex = 0; // scrolls by keyboard
    const status = el("div", "set-sub"); status.setAttribute("role", "status");
    const pick = el("div", "scope-budgets-row"); pick.append(which, again);
    const act = el("div", "scope-budgets-row"); act.append(reason, save);
    root.replaceChildren(head, pick, list, more, act, confirm, status);

    const mode = () => which.value as ReportList;
    const say = (key?: string, vars?: Record<string, string | number>) => { status.textContent = key ? t(key, vars) : ""; };
    const number = (v: string) => BigInt(v).toLocaleString(getLocale());
    const dollars = (v: string) => `$${usdOf(v, getLocale())}`;

    function drop() { asked = []; confirm.hidden = true; }
    function sync() {
      const writes = entries.some(e => e.input);
      list.setAttribute("aria-label", t(`usageReport.list.${mode()}`));
      which.disabled = again.disabled = more.disabled = busy;
      more.hidden = next === null;
      act.hidden = !writes;
      reason.disabled = save.disabled = busy || !writes;
      confirmYes.disabled = confirmNo.disabled = busy;
      for (const e of entries) if (e.input) e.input.disabled = busy;
    }
    const costText = (row: ReportRow) => row.costMicros === null ? t("usageReport.costUnknown") : t("usageReport.cost", { amount: dollars(row.costMicros) });
    function add(row: ReportRow) {
      const item = el("div", "usage-reports-item"); item.setAttribute("role", "listitem");
      const title = el("b", "set-title", `${row.provider} · ${row.model}`); title.dir = "ltr";
      const facts = [new Date(row.at).toLocaleString(getLocale()),
        row.tokens ? t("usageReport.tokens", { input: number(row.tokens.input), output: number(row.tokens.output) }) : t("usageReport.noTokens")];
      const who = el("span", "set-sub", row.by ? t("usageReport.by", { person: row.by }) : "");
      const call = el("span", "set-sub usage-reports-id", row.callId); call.dir = "ltr";
      const now = el("span", "set-sub"); const note = el("span", "set-sub"); note.setAttribute("aria-live", "polite");
      const entry: Entry = { row, now, note };
      if (row.refused) {
        now.textContent = t(row.refused.storedSince ? "usageReport.storedSince" : `usageReport.refused.${row.refused.reason ?? "other"}`);
      } else {
        now.textContent = costText(row);
        // A cost already stated here can be corrected here: "known" lists only what the server priced.
        const input = entry.input = el("input", "key-input"); input.type = "text"; input.inputMode = "decimal"; input.autocomplete = "off";
        input.placeholder = "USD"; input.setAttribute("aria-label", t("usageReport.amountOf", { model: row.model, call: row.callId }));
        input.addEventListener("input", () => { note.textContent = ""; drop(); });
        input.addEventListener("keydown", e => {
          if (e.key !== "Enter" || e.isComposing || e.repeat) return;
          e.preventDefault();
          if (!busy && live()) ask();
        });
      }
      item.append(title, el("span", "set-sub", facts.join(" · ")), who, call, now, ...(entry.input ? [entry.input] : []), note);
      entries.push(entry);
      list.append(item);
    }

    async function run(task: () => Promise<HTMLElement | undefined | void>) {
      if (busy || !live()) return;
      // Disabling a control drops the keyboard focus; give it back afterwards.
      const focused = document.activeElement as HTMLElement | null, inside = !!focused && root.contains(focused);
      busy = true; say(); sync();
      let landing: HTMLElement | undefined | void;
      try { landing = await task(); } catch { if (live()) say("usageReport.failed"); }
      finally {
        busy = false;
        if (live()) {
          sync();
          const at = document.activeElement;
          // A hidden control cannot take the focus back: then the first new row does, or the list choice.
          const usable = !!focused && root.contains(focused) && !(focused as HTMLInputElement).disabled && !focused.hidden && !confirm.contains(focused);
          if (inside && (!at || at === document.body || at === focused)) (usable ? focused! : landing || which).focus();
        }
      }
    }

    const load = (after?: string) => run(async () => {
      drop();
      if (!after) { entries = []; next = null; list.replaceChildren(); }
      const had = entries.length;
      // Newest first, settled ones included: an old call that still waits must not hide behind them.
      for (let i = 0, at = after; i < SETTLED_PAGES; i++) {
        const page = await api.load(mode(), at);
        if (!live()) return;
        next = page.next;
        // Reports arrive while pages are read: one call stays one row.
        const seen = new Set(entries.map(e => e.row.callId));
        for (const row of page.rows) if (mode() === "refused" || !seen.has(row.callId)) add(row);
        if (mode() !== "waiting" || !next || page.rows.some(r => r.costMicros === null)) break;
        at = next;
      }
      if (!entries.length) say(`usageReport.none.${mode()}`);
      return after ? entries[had]?.input ?? list : undefined;
    });

    /** Checks everything first: with one wrong amount nothing is sent. */
    function ask() {
      drop();
      const typed: typeof asked = [];
      let wrong: Entry | undefined;
      for (const entry of entries) {
        if (!entry.input) continue;
        const v = typedMicros(entry.input.value, getLocale());
        if (v === "empty") continue;
        if (v === "invalid") { entry.note.textContent = t("usageReport.invalid"); wrong ??= entry; continue; }
        typed.push({ entry, micros: v.micros });
      }
      if (wrong) { say("usageReport.invalid"); wrong.input!.focus(); return; }
      if (!typed.length) { say("usageReport.empty"); return; }
      if (typed.length > MAX_SETTLEMENTS) { say("usageReport.tooMany", { n: MAX_SETTLEMENTS }); return; }
      if (reason.value.trim().length < 3) { say("usageReport.reasonNeeded"); reason.focus(); return; }
      say();
      asked = typed;
      // New costs and corrections are named apart: a correction replaces an amount that counts already.
      const question = (key: string, part: typeof asked) => part.length === 0 ? [] :
        [t(key, { n: part.length, amount: dollars(part.reduce((sum, a) => sum + BigInt(a.micros), 0n).toString()) })];
      confirmText.textContent = [...question("usageReport.askSettle", typed.filter(a => a.entry.row.costMicros === null)),
        ...question("usageReport.askCorrect", typed.filter(a => a.entry.row.costMicros !== null))].join(" ");
      confirm.setAttribute("aria-label", confirmText.textContent);
      confirm.hidden = false;
      confirmNo.focus();
    }

    const finish = (e: Entry, micros: string) => {
      e.row = { ...e.row, costMicros: micros };
      e.now.textContent = costText(e.row); e.note.textContent = t("usageReport.saved");
      if (e.input) e.input.value = "";
    };
    const write = () => run(async () => {
      const work = asked, why = reason.value.trim();
      drop();
      if (!work.length) return;
      let saved = 0, left: number | null = null;
      const first = work.filter(a => a.entry.row.costMicros === null), again = work.filter(a => a.entry.row.costMicros !== null);
      if (first.length) {
        const got = await api.settle(first.map(a => ({ callId: a.entry.row.callId, costMicros: a.micros })), why);
        if (!live()) return;
        if (typeof got === "string") { say(`usageReport.${got === "invalid" ? "rejected" : got}`); return; }
        left = got.remaining;
        for (const a of first) {
          const result = got.results.get(a.entry.row.callId);
          if (result === "settled") { finish(a.entry, a.micros); saved++; }
          else a.entry.note.textContent = t(`usageReport.result.${result ?? "unclear"}`);
        }
      }
      for (const a of again) {
        const seen = a.entry.row.costMicros!;
        const got = await api.correct(a.entry.row.callId, seen, a.micros, why).catch(() => ({ kind: "unknown" }) as const);
        if (!live()) return;
        if (got.kind === "saved") { finish(a.entry, a.micros); saved++; }
        else if (got.kind === "changed") {
          a.entry.row = { ...a.entry.row, costMicros: got.costMicros };
          a.entry.now.textContent = costText(a.entry.row);
          a.entry.note.textContent = t("usageReport.changed");
        } else if (got.kind === "forbidden") { say("usageReport.forbidden"); if (saved) status.textContent += ` ${t("usageReport.done", { n: saved, total: work.length })}`; return; }
        else a.entry.note.textContent = t(got.kind === "missing" ? "usageReport.result.missing" : got.kind === "invalid" ? "usageReport.rejected" : "usageReport.result.unclear");
      }
      say("usageReport.done", { n: saved, total: work.length });
      if (saved === work.length && left !== null) status.textContent += ` ${t(left ? "usageReport.remaining" : "usageReport.allDone", { n: left })}`;
    });

    which.addEventListener("change", () => void load());
    reason.addEventListener("input", drop);
    confirm.hidden = true;
    root.hidden = false;
    void load();
  }

  /** What stands in the reason now, or still waits to be shown. */
  return { root, open, close, typed: () => field?.value ?? given };
}
