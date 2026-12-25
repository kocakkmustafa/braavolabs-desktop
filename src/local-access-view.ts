// EK1-06: the "Models for other tools" block of the Keys settings page. It stays hidden until the daemon on this
// computer answers that its local address is switched on. A list that cannot be read is shown as unknown, never as
// "nobody has access". The token is on the screen once, until the person hides it or leaves the page.
import { isolated, ltr } from "./bidi";
import { modelOptions, parseModelRef, type DaemonModels } from "./daemon-client";
import { formatUsd, getLocale } from "./i18n";
import { LocalAccessError, type GivenAccess, type LocalAccess, type LocalAccessClient, type LocalAccessList, unseen } from "./local-access";

type T = (key: string, vars?: Record<string, string | number>) => string;
const SAID = new Set(["NAME_USED", "STOPPED", "ASKING", "NO_CONFIRMATION", "NOT_CONFIRMED", "CHANGED", "ROLE", "SEAT", "SIGNED_OUT", "UNREACHABLE", "NO_ANSWER", "NOT_RUNNING"]);
const MAX_MODELS = 10;

type Unread = "unknown" | "closed";
const unread = (error: unknown): Unread => (error instanceof LocalAccessError && error.code === "CLOSED" ? "closed" : "unknown");

export function mountLocalAccess(d: { t: T; api: LocalAccessClient; models: () => Promise<DaemonModels>; current: () => boolean; copy?: (value: string) => Promise<void> }) {
  const { t, api } = d;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el("div", "sheet-sec scope-stop"); // the look of the blocks on the Approvals page
  root.hidden = true;
  let page = 0; let open_ = false;
  const asking = new Set<string>(); // names whose question may still stand, also after the page was left

  /** Leaving the page or signing out: late answers are dropped and the token leaves the screen. */
  function close() { page++; open_ = false; root.hidden = true; root.replaceChildren(); }

  /** Idempotent while the page stays open. */
  function open() {
    if (open_ || !d.current()) return;
    open_ = true; const mine = ++page;
    const live = () => page === mine && d.current();
    void api.list().catch((error: unknown) => (error instanceof LocalAccessError && ["OFF", "NOT_RUNNING"].includes(error.code) ? "off" as const : unread(error)))
      .then(first => { if (live() && first !== "off") build(live, first); });
  }

  function build(live: () => boolean, first: LocalAccessList | Unread) {
    let busy = false; let asked: LocalAccess | "all" | undefined; let reads = 0;
    const button = (label: string, run: (b: HTMLButtonElement) => void, cls = "set-btn") => {
      const b = el("button", cls, label); b.type = "button";
      b.addEventListener("click", () => { if (!busy && live()) run(b); });
      b.addEventListener("keydown", e => { if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault(); });
      return b;
    };
    const input = (label: string, type: string, value = "") => {
      const n = el("input", "key-input"); n.type = type; n.value = value; n.autocomplete = "off"; n.spellcheck = false;
      n.placeholder = label; n.setAttribute("aria-label", label);
      return n;
    };
    const named = (label: string, control: HTMLElement) => { const l = el("label", "set-sub", `${label} `); l.append(control); return l; };
    const when = (iso: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium" }).format(new Date(iso));

    const head = el("div", "set-meta");
    head.append(el("b", "set-title", t("localAccess.title")), el("span", "set-sub", t("localAccess.note")),
      el("span", "set-sub", t("localAccess.cannot")), el("span", "set-sub", t("localAccess.provider")));

    // Who has access.
    const state = el("div", "scope-stop-list"); state.setAttribute("aria-live", "polite");
    const again = button(t("scopeStop.reload"), () => void refresh());
    const endAll = button(t("localAccess.takeBackAll"), b => ask("all", b)); endAll.hidden = true;
    const foot = el("div", "scope-stop-row"); foot.append(again, endAll);
    const question = el("div", "scope-stop-ask"); question.setAttribute("role", "group"); question.hidden = true;
    const words = el("div", "set-title"); let opener: HTMLElement = again;
    const yes = button(t("localAccess.takeBack"), () => void takeBack(), "kill-btn");
    const no = button(t("panel.cancel"), () => { ask(); (root.contains(opener) ? opener : again).focus(); });
    const answers = el("div", "scope-stop-row"); answers.append(yes, no);
    question.append(words, el("div", "set-sub", t("localAccess.atOnce")), answers);

    // Another tool.
    const name = input(t("localAccess.name"), "text"); name.maxLength = 60;
    const picks = el("div", "scope-stop-row"); picks.setAttribute("role", "group"); picks.setAttribute("aria-label", t("localAccess.models"));
    const boxes: Array<{ id: string; box: HTMLInputElement }> = [];
    const other = ltr(input(t("localAccess.otherModel"), "text")); other.maxLength = 120;
    const limit = input(t("localAccess.limit"), "number", "5"); limit.min = "0.01"; limit.step = "any";
    const days = input(t("localAccess.days"), "number", "30"); days.min = "1"; days.max = "90"; days.step = "1";
    const company = el("select"); const pays = named(t("localAccess.company"), company); pays.hidden = true;
    const give = button(t("localAccess.give"), () => void giveAccess(), "set-btn primary");
    const numbers = el("div", "scope-stop-row"); numbers.append(named(t("localAccess.limit"), limit), named(t("localAccess.days"), days), pays);
    const form = el("div", "scope-stop-ask"); form.setAttribute("role", "group"); form.setAttribute("aria-label", t("localAccess.give"));
    form.append(name, el("div", "set-sub", t("localAccess.models")), picks, other, numbers, give);
    const status = el("div", "set-sub"); status.setAttribute("role", "status");
    const shown = el("div", "scope-stop-ask"); shown.setAttribute("role", "group"); shown.hidden = true;
    root.replaceChildren(head, state, foot, question, form, status, shown);

    const failed = (error: unknown): string => {
      const e = error instanceof LocalAccessError ? error : new LocalAccessError("NO_ANSWER");
      if (SAID.has(e.code)) return t(`localAccess.error.${e.code === "CHANGED" ? "NOT_CONFIRMED" : e.code}`);
      return e.message ? isolated(e.message) : t("localAccess.error.NO_ANSWER");
    };
    const used = (a: LocalAccess) => t("localAccess.used", { spent: formatUsd(a.spentUsd), limit: formatUsd(a.limitUsd), calls: a.calls });
    const how = (a: LocalAccess) => a.state === "live" ? t("localAccess.until", { when: when(a.expiresAt) }) : a.state === "expired" ? t("localAccess.expired")
      : t(a.endedWhy === "signed-out" ? "localAccess.endedSignOut" : a.endedWhy === "computer-removed" ? "localAccess.endedComputer" : "localAccess.endedByYou");

    function draw(got: LocalAccessList | Unread) {
      state.replaceChildren();
      if (typeof got === "string") { if (got === "closed") state.append(el("div", "set-sub", t("localAccess.closed"))); state.append(el("div", "set-sub", t("localAccess.unknown"))); endAll.hidden = false; return; } // "take back all" may still work
      state.append(got.address ? el("div", "set-sub", t("localAccess.address", { address: isolated(got.address) })) : el("div", "set-sub", t("localAccess.closed")));
      const living = got.access.filter(a => a.state === "live");
      const lost = unseen.names().filter(n => asking.has(n) || living.some(a => a.name === n));
      unseen.keep(lost); // the others were never given, or have ended
      if (!living.length) state.append(el("div", "set-sub", t("localAccess.none")));
      for (const a of [...living, ...got.access.filter(x => x.state !== "live").slice(0, 5)]) {
        const line = el("div", "scope-stop-row"); const about = el("div", "set-meta");
        about.append(el("b", "set-title", isolated(a.name)), ltr(el("span", "set-sub", a.models.join(", "))),
          el("span", "set-sub", [used(a), how(a), a.companyName ? isolated(a.companyName) : null].filter(Boolean).join(" · ")));
        if (a.state === "live" && lost.includes(a.name) && !asking.has(a.name)) about.append(el("span", "set-sub", t("localAccess.unseen")));
        line.append(about);
        if (a.state === "live") {
          const end = button(t("localAccess.takeBack"), b => ask(a, b));
          end.setAttribute("aria-label", `${t("localAccess.takeBack")}: ${isolated(a.name)}`);
          line.append(end);
        }
        state.append(line);
      }
      endAll.hidden = living.length < 2;
    }
    function ask(what?: LocalAccess | "all", from: HTMLElement = again) {
      asked = what; question.hidden = !what;
      if (!what) return;
      status.textContent = "";
      words.textContent = what === "all" ? t("localAccess.askAll") : t("localAccess.ask", { name: isolated(what.name) });
      question.setAttribute("aria-label", words.textContent);
      opener = from; no.focus();
    }
    async function refresh() {
      const read = ++reads; ask();
      const got = await api.list().catch(unread);
      if (live() && read === reads) draw(got);
    }
    /** One change at a time; its answer stays readable above the new list. */
    async function change(run: () => Promise<string>, next: HTMLElement) {
      const controls = () => [again, endAll, yes, no, name, other, limit, days, company, give, ...boxes.map(b => b.box)];
      busy = true; for (const n of controls()) n.disabled = true;
      const said = await run();
      busy = false;
      if (!live()) return;
      for (const n of controls()) n.disabled = false;
      await refresh();
      if (!live()) return;
      status.textContent = said;
      const at = document.activeElement;
      if (!at || at === document.body || root.contains(at)) next.focus();
    }
    async function takeBack() {
      const what = asked; if (!what) return;
      await change(async () => {
        try { return t(await api.end(what === "all" ? undefined : what.id) ? "localAccess.takenBack" : "localAccess.endedAlready"); }
        catch (error) { return failed(error); }
      }, again);
    }
    async function giveAccess() {
      const typed = other.value.split(",").map(v => v.trim()).filter(Boolean).map(parseModelRef);
      const models = [...new Set([...boxes.filter(b => b.box.checked).map(b => b.id), ...typed.map(m => (m ? `${m.provider}/${m.model}` : ""))])];
      const limitUsd = Number(limit.value), many = Number(days.value);
      if (!name.value.trim()) { status.textContent = t("localAccess.needName"); name.focus(); return; }
      if (!models.length || models.length > MAX_MODELS || models.includes("")) { status.textContent = t("localAccess.needModel", { max: MAX_MODELS, example: "ANTHROPIC/claude-sonnet-5-5" }); other.focus(); return; }
      if (!(limitUsd >= 0.01) || !Number.isInteger(many) || many < 1 || many > 90) { status.textContent = t("localAccess.needLimit"); limit.focus(); return; }
      hide(); ask(); status.textContent = t("localAccess.confirm");
      let given: GivenAccess | undefined; const called = name.value.trim();
      const before = unseen.names().includes(called); unseen.add(called); asking.add(called);
      await change(async () => {
        try { given = await api.give({ name: called, models, limitUsd, days: many, ...(company.value ? { companyId: company.value } : {}) }); }
        catch (error) {
          // The service said no: nothing was given now. An access that already has this name was given in the open.
          if (!before && error instanceof LocalAccessError && !["NO_ANSWER", "NOT_RUNNING", "UNREADABLE"].includes(error.code)) unseen.drop(called);
          return failed(error);
        } finally { asking.delete(called); }
        // Nobody saw the token: an access that no one can use or knows of does not stay. When this fails, the list says so.
        if (!live()) { void api.end(given.access.id).then(() => unseen.drop(called), () => undefined); given = undefined; return ""; }
        unseen.drop(called);
        name.value = other.value = ""; for (const b of boxes) b.box.checked = false;
        show(given);
        return t("localAccess.given", { name: isolated(given.access.name) });
      }, give);
      if (given && live()) copyIt?.focus();
    }
    let copyIt: HTMLButtonElement | undefined;
    function hide() { shown.replaceChildren(); shown.hidden = true; copyIt = undefined; }
    function show(g: GivenAccess) {
      const token = ltr(el("code", undefined, g.token)); token.setAttribute("translate", "no");
      const copied = el("span", "set-sub"); copied.setAttribute("role", "status");
      copyIt = button(t("localAccess.copy"), () => {
        void (d.copy ?? (v => navigator.clipboard.writeText(v)))(g.token).then(() => { copied.textContent = t("publish.copied"); }, () => { copied.textContent = t("localAccess.copyFailed"); });
      });
      const row = el("div", "scope-stop-row"); row.append(copyIt, button(t("localAccess.hide"), () => { hide(); again.focus(); }), copied);
      shown.replaceChildren(el("div", "set-title", t("localAccess.once")), token, row,
        ...(g.address ? [el("div", "set-sub", t("localAccess.openai", { address: isolated(`${g.address}/v1`) })), el("div", "set-sub", t("localAccess.anthropic", { address: isolated(g.address) }))] : []));
      shown.hidden = false;
    }

    draw(first);
    root.hidden = false;
    void d.models().then(got => {
      if (!live()) return;
      for (const o of modelOptions(got)) {
        const id = `${o.provider}/${o.model}`; const box = el("input"); box.type = "checkbox"; box.disabled = busy;
        const label = el("label", "set-sub"); label.append(box, ltr(el("span", undefined, ` ${id}`)));
        boxes.push({ id, box }); picks.append(label);
      }
    }, () => undefined);
    void api.companies().then(rows => {
      if (!live() || rows.length < 2) return; // the only company needs no question
      for (const c of rows) { const o = el("option", undefined, c.name); o.value = c.id; company.append(o); }
      company.value = rows[0].id; pays.hidden = false;
    }, () => undefined);
  }

  return { root, open, close };
}
