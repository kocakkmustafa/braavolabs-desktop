// AJS-03: the "monthly limits" block of the Approvals settings page. It stays
// hidden until the server says this user is an administrator, asks only while
// the page is open, and forgets everything when the page closes.
import type { RequestOpts } from "./client";
import type { Config } from "./config";
import { formatUsd } from "./i18n";
import { createScopeBudgets, typedLimit, type ScopeLimit, type ScopeRow } from "./scope-budgets";

const QUIET_MS = 1000;
type T = (key: string, vars?: Record<string, string | number>) => string;

export function mountScopeBudgets(d: { t: T; cfg: Config; current: () => boolean; fetchImpl?: RequestOpts["fetchImpl"] }) {
  const { t } = d;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el("div", "sheet-sec scope-budgets");
  root.hidden = true;
  let controller: AbortController | undefined;

  /** Leaving the page, sign-out or "Stop everything": late answers are dropped, nothing more is sent. */
  function close() {
    controller?.abort();
    controller = undefined;
    root.hidden = true;
    root.replaceChildren();
  }

  /** Idempotent while the page stays open. */
  function open() {
    if (controller || !d.current()) return;
    const mine = controller = new AbortController();
    const live = () => controller === mine && !mine.signal.aborted && d.current();
    const api = createScopeBudgets({ cfg: d.cfg, fetchImpl: d.fetchImpl, signal: mine.signal });
    void api.allowed().then(ok => { if (ok && live()) build(api, live); }, () => { /* not shown without a clear answer */ });
  }

  function build(api: ReturnType<typeof createScopeBudgets>, live: () => boolean) {
    let busy = false;
    /** After "changed by someone else": a click already on its way (double click, held key) must not overwrite. */
    let quietUntil = 0;
    const ready = () => !busy && live() && Date.now() >= quietUntil;
    let rows: ScopeRow[] = [];

    const head = el("div", "set-meta");
    head.append(el("b", "set-title", t("scopeBudget.title")), el("span", "set-sub", t("scopeBudget.note")));
    const company = el("select"); company.setAttribute("aria-label", t("panel.company"));
    const item = el("select"); item.setAttribute("aria-label", t("scopeBudget.item"));
    const now = el("div", "set-sub"); now.setAttribute("aria-live", "polite");
    const input = el("input", "key-input"); input.type = "text"; input.inputMode = "decimal"; input.autocomplete = "off";
    input.placeholder = "USD"; input.setAttribute("aria-label", t("panel.budget"));
    const button = (label: string, run: () => void, cls = "set-btn") => {
      const b = el("button", cls, label); b.type = "button";
      b.addEventListener("click", () => { if (ready()) run(); });
      b.addEventListener("keydown", e => { if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault(); });
      return b;
    };
    const save = button(t("panel.budgetSave"), () => submit(), "set-btn primary");
    const clear = button(t("scopeBudget.remove"), () => { askRemove(true); confirmNo.focus(); });
    const again = button(t("scopeBudget.reload"), () => void (company.value ? load(item.value) : start()));
    const confirm = el("div", "scope-budgets-row"); confirm.setAttribute("role", "group");
    const confirmText = el("span", "set-sub");
    const confirmYes = button(t("scopeBudget.remove"), () => void write(null));
    const confirmNo = button(t("panel.cancel"), () => { askRemove(false); clear.focus(); });
    confirm.append(confirmText, confirmYes, confirmNo);
    const status = el("div", "set-sub"); status.setAttribute("role", "status");
    const cut = el("div", "set-sub", t("scopeBudget.truncated"));
    const cutCompanies = el("div", "set-sub", t("scopeBudget.truncatedCompanies"));
    const row = el("div", "scope-budgets-row");
    row.append(company, item, input, save, clear, again);
    root.replaceChildren(head, row, now, confirm, cutCompanies, cut, status);

    const keyOf = (r: ScopeRow) => `${r.kind}:${r.id}`;
    const picked = () => rows.find(r => keyOf(r) === item.value);
    const say = (key?: string) => { status.textContent = key ? t(key) : ""; };
    const limitText = (limit: ScopeLimit) =>
      limit === null ? t("scopeBudget.none")
        : limit === "unreadable" ? t("scopeBudget.unreadable")
          : limit === 0 ? t("scopeBudget.zero")
            : t("scopeBudget.current", { amount: formatUsd(limit) });

    function askRemove(on: boolean) {
      const r = picked();
      confirm.hidden = !on || !r;
      confirmText.textContent = r ? t(r.kind === "project" ? "scopeBudget.removeAskProject" : "scopeBudget.removeAskAgent", { name: r.name }) : "";
      confirm.setAttribute("aria-label", confirmText.textContent);
    }
    function sync() {
      const r = picked();
      now.textContent = r ? limitText(r.limit) : "";
      company.disabled = busy;
      item.disabled = input.disabled = save.disabled = busy || !r;
      again.disabled = busy;
      clear.disabled = busy || !r || r.limit === null;
      confirmYes.disabled = confirmNo.disabled = busy;
    }
    function render(keep: string) {
      item.replaceChildren();
      for (const kind of ["project", "agent"] as const) {
        const group = el("optgroup"); group.label = t(kind === "project" ? "scopeBudget.projects" : "panel.tab.agents");
        const mine = rows.filter(r => r.kind === kind);
        // The closed selector does not show the group, so each entry names its kind.
        const label = kind === "project" ? "scopeBudget.itemProject" : "scopeBudget.itemAgent";
        for (const r of mine) { const o = el("option", undefined, t(label, { name: r.name })); o.value = keyOf(r); group.append(o); }
        if (mine.length) item.append(group);
      }
      // Rows are ordered projects first, like the list.
      item.value = rows.some(r => keyOf(r) === keep) ? keep : rows.length ? keyOf(rows[0]) : "";
      // A typed amount belongs to the item it was typed for, never to the one selected instead.
      if (item.value !== keep) input.value = "";
    }
    async function run(task: () => Promise<void>) {
      if (busy || !live()) return;
      // Disabling a control drops the keyboard focus; give it back afterwards.
      const focused = [save, clear, again, confirmYes, input, company].find(n => n === document.activeElement);
      busy = true; say(); askRemove(false); sync();
      try { await task(); } catch { if (live()) say("scopeBudget.failed"); }
      finally {
        busy = false;
        if (live()) {
          sync();
          const at = document.activeElement; // the user may have moved on meanwhile
          if (focused && (!at || at === document.body || root.contains(at))) {
            (focused === confirmYes || focused.disabled ? input : focused).focus();
          }
        }
      }
    }
    async function read(keep: string) {
      let got: Awaited<ReturnType<typeof api.load>> = { rows: [], truncated: false };
      try { if (company.value) got = await api.load(company.value); }
      finally { if (live()) { rows = got.rows; cut.hidden = !got.truncated; render(keep); } }
    }
    const load = (keep = "") => run(async () => {
      input.value = "";
      await read(keep);
      if (live() && !rows.length) say("scopeBudget.nothing");
    });
    function submit() {
      const v = typedLimit(input.value);
      if (v === "empty" || v === "invalid") { askRemove(false); say(`scopeBudget.${v}`); return; }
      void write(v);
    }
    const write = (next: number | null) => run(async () => {
      const seen = picked();
      if (!seen) return;
      const key = keyOf(seen);
      if (seen.limit === "unreadable") {
        // The server cannot compare it: make sure nobody repaired it meanwhile.
        await read(key);
        if (!live()) return;
        const fresh = rows.find(r => keyOf(r) === key);
        if (!fresh) { say("scopeBudget.missing"); return; }
        if (fresh.limit !== "unreadable") { quietUntil = Date.now() + QUIET_MS; say("scopeBudget.changed"); return; }
      }
      const res = await api.save(seen, next, seen.limit);
      if (!live()) return;
      if (res.kind === "saved" || res.kind === "changed") {
        rows = rows.map(r => (keyOf(r) === key ? { ...r, limit: res.limit } : r));
        if (res.limit === next) input.value = "";
      }
      // The limit is already the wanted one, e.g. the repeat of a save whose answer was lost.
      const done = res.kind === "changed" && res.limit === next;
      if (res.kind === "changed" && !done) quietUntil = Date.now() + QUIET_MS;
      say(`scopeBudget.${done ? "saved" : res.kind === "unknown" ? "failed" : res.kind}`);
    });

    input.addEventListener("keydown", e => {
      if (e.key !== "Enter" || e.isComposing || e.repeat) return;
      e.preventDefault();
      if (ready()) submit();
    });
    company.addEventListener("change", () => void load());
    item.addEventListener("change", () => { input.value = ""; say(); askRemove(false); sync(); });
    confirm.hidden = cut.hidden = cutCompanies.hidden = true;
    root.hidden = false;
    /** Also behind "Load again" as long as there is no company to load. */
    const start = () => run(async () => {
      const all = await api.companies();
      if (!live()) return;
      company.replaceChildren();
      for (const c of all.rows) { const o = el("option", undefined, c.name); o.value = c.id; company.append(o); }
      if (all.rows.length) company.value = all.rows[0].id;
      cutCompanies.hidden = !all.truncated;
      await read("");
      if (live() && !rows.length) say("scopeBudget.nothing");
    });
    void start();
  }

  return { root, open, close };
}
