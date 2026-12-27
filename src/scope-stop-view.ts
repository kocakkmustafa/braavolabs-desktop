// ONY-05: the "Stop work on the server" block of the Approvals settings page. It
// stays hidden until the server answers, and for good while the server answers
// 404. A list that cannot be read is shown as unknown, never as "nothing is
// stopped", and the stop itself stays usable then.
import { isolated } from "./bidi";
import type { RequestOpts } from "./client";
import type { Config } from "./config";
import { getLocale } from "./i18n";
import { saidReason, type Said } from "./refusal";
import { createScopeStop, type ChangeResult, type Latch, type StopScope, type StopTarget } from "./scope-stop";

/** How long the first list may take before the block is shown without it. */
const SLOW_MS = 8_000;
type T = (key: string, vars?: Record<string, string | number>) => string;
const WORDS: Record<StopScope, string> = { tenant: "Team", company: "Company", agent: "Agent" };

/** `reason`: what this account had typed for a stop when its session ended elsewhere; put into the next question. */
export function mountScopeStop(d: { t: T; cfg: Config; reason?: string; current: () => boolean; fetchImpl?: RequestOpts["fetchImpl"] }) {
  const { t } = d;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el("div", "sheet-sec scope-stop");
  root.hidden = true;
  let controller: AbortController | undefined;
  let given = d.reason ?? "";
  const waiting = () => given;
  let typed = waiting;

  /** Leaving the page or signing out: late answers are dropped. A stop already sent is not cut. */
  function close() {
    controller?.abort();
    controller = undefined;
    typed = waiting;
    root.hidden = true;
    root.replaceChildren();
  }

  /** Idempotent while the page stays open. */
  function open() {
    if (controller || !d.current()) return;
    const mine = controller = new AbortController();
    const live = () => controller === mine && !mine.signal.aborted && d.current();
    const api = createScopeStop({ cfg: d.cfg, fetchImpl: d.fetchImpl, signal: mine.signal });
    // A server that hangs is when a stop matters most: after a while the block appears with an unknown state.
    let late: ((got: Latch[] | "unknown" | "off") => void) | undefined;
    const slow = setTimeout(() => { if (live()) late = build(api, live, "unknown"); }, SLOW_MS);
    void api.list().catch(() => "unknown" as const).then(first => {
      clearTimeout(slow);
      if (!live()) return;
      if (late) late(first); else if (first !== "off") build(api, live, first);
    });
  }

  function build(api: ReturnType<typeof createScopeStop>, live: () => boolean, first: Latch[] | "unknown") {
    let busy = false;
    let companies: StopTarget[] = [];
    let agents: StopTarget[] = [];
    let companiesComplete = true;
    let asked: { kind: "stop" | "release"; target: StopTarget } | undefined;
    /** Only the newest read may draw the list. */
    let reads = 0;

    const button = (label: string, run: (b: HTMLButtonElement) => void, cls = "set-btn") => {
      const b = el("button", cls, label); b.type = "button";
      b.addEventListener("click", () => { if (!busy && live()) run(b); });
      b.addEventListener("keydown", e => { if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault(); });
      return b;
    };
    /** The first entry (value "") is the wider scope: the whole team, or the whole company. */
    function fill(select: HTMLSelectElement, wide: string, rows: StopTarget[]) {
      select.replaceChildren();
      const add = (value: string, label: string) => { const o = el("option", undefined, label); o.value = value; select.append(o); };
      add("", t(wide));
      for (const x of rows) add(x.id!, t(`scopeStop.${x.scope}`, { name: x.name }));
      select.value = "";
    }

    const head = el("div", "set-meta");
    head.append(el("b", "set-title", t("scopeStop.title")), el("span", "set-sub", t("scopeStop.note")));
    const state = el("div", "scope-stop-list"); state.setAttribute("aria-live", "polite");
    const pick = el("select"); pick.setAttribute("aria-label", t("scopeStop.scope"));
    const pickAgent = el("select"); pickAgent.setAttribute("aria-label", t("scopeStop.scope")); pickAgent.hidden = true;
    fill(pick, "scopeStop.team", []);
    const stop = button(t("scopeStop.stop"), b => ask("stop", chosen(), b), "kill-btn");
    const again = button(t("scopeStop.reload"), () => void refresh());
    const row = el("div", "scope-stop-row"); row.append(pick, pickAgent, stop, again);
    const cut = el("div", "set-sub", t("scopeStop.partialList")); cut.hidden = true;

    const question = el("div", "scope-stop-ask"); question.setAttribute("role", "group"); question.hidden = true;
    const words = el("div", "set-title");
    const how = el("div", "set-sub");
    const reason = el("input", "key-input"); reason.type = "text"; reason.maxLength = 500; reason.autocomplete = "off";
    reason.placeholder = t("scopeStop.reason"); reason.setAttribute("aria-label", t("scopeStop.reason"));
    const yes = button("", () => void send(), "kill-btn");
    let opener: HTMLElement = stop;
    const no = button(t("panel.cancel"), () => { ask(); (root.contains(opener) ? opener : stop).focus(); });
    const answers = el("div", "scope-stop-row"); answers.append(reason, yes, no);
    question.append(words, how, answers);
    const status = el("div", "set-sub"); status.setAttribute("role", "status");
    root.replaceChildren(head, state, row, cut, question, status);

    const chosen = (): StopTarget =>
      agents.find(x => x.id === pickAgent.value) ?? companies.find(x => x.id === pick.value) ?? { scope: "tenant", name: "" };
    const when = (iso: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

    function ask(kind?: "stop" | "release", target?: StopTarget, from: HTMLElement = stop) {
      asked = kind && target ? { kind, target } : undefined;
      question.hidden = !asked;
      reason.value = asked?.kind === "stop" ? given : "";
      if (asked?.kind === "stop") given = "";
      if (!asked) return;
      status.textContent = "";
      const title = t(`scopeStop.ask${asked.kind === "release" ? "Release" : ""}${WORDS[asked.target.scope]}`, { name: asked.target.name });
      words.textContent = title;
      question.setAttribute("aria-label", title);
      how.textContent = t(asked.kind === "stop" ? "scopeStop.how" : "scopeStop.releaseHow");
      reason.hidden = asked.kind !== "stop";
      yes.textContent = t(`scopeStop.${asked.kind}`);
      yes.className = asked.kind === "stop" ? "kill-btn" : "set-btn primary";
      opener = from;
      no.focus();
    }
    function draw(latches: Latch[] | "unknown" | "loading") {
      state.replaceChildren();
      if (typeof latches === "string") { state.append(el("div", "set-sub", t(`scopeStop.${latches}`))); return; }
      if (!latches.length) state.append(el("div", "set-sub", t("scopeStop.none")));
      for (const l of latches) {
        const name = l.targetName ?? l.targetId;
        const line = el("div", "scope-stop-row");
        const about = el("div", "set-meta");
        about.append(el("b", "set-title", t(`scopeStop.is${WORDS[l.scope]}`, { name })),
          el("span", "set-sub", t("scopeStop.by", { who: l.engagedByName ?? l.engagedBy, when: when(l.engagedAt) })));
        if (l.reason) about.append(el("span", "set-sub", t("scopeStop.why", { reason: isolated(l.reason) })));
        const free = button(t("scopeStop.release"), b => ask("release", { scope: l.scope, id: l.targetId, name }, b));
        free.setAttribute("aria-label", `${t("scopeStop.release")}: ${l.scope === "tenant" ? t("scopeStop.team") : name}`);
        line.append(about, free);
        state.append(line);
      }
    }
    async function refresh() {
      const read = ++reads;
      draw("loading");
      let got: Latch[] | "unknown" | "off";
      try { got = await api.list(); } catch { got = "unknown"; }
      if (!live() || read !== reads) return;
      show(got);
    }
    function show(got: Latch[] | "unknown" | "off") {
      if (got === "off") { root.hidden = true; root.replaceChildren(); } else draw(got);
    }
    /** A refusal without a reason known here: the server's own words inside our sentence. */
    const why = (r: ChangeResult): Said => r.kind !== "refused" ? { said: "" } : saidReason(r.body, r.reason, t) ?? { said: r.reason };
    const said = (r: ChangeResult): string =>
      r.kind === "stopped" ? [t("scopeStop.done", { count: r.stopped }), ...(r.failed ? [t("scopeStop.partial", { count: r.failed })] : [])].join(" ")
        : r.kind === "released" ? t(r.count ? "scopeStop.released" : "scopeStop.nothing")
          : r.kind === "refused" ? t("scopeStop.refused", { reason: isolated(why(r).said) }) : t("scopeStop.unclear");
    async function send() {
      if (!asked) return;
      const { kind, target } = asked;
      const controls = [pick, pickAgent, stop, again, yes, no, reason];
      busy = true;
      for (const n of controls) n.disabled = true;
      const result = await api.change(kind, target, reason.value.trim() || undefined);
      busy = false;
      if (!live()) return;
      for (const n of controls) n.disabled = false;
      ask();
      status.textContent = said(result);
      const { detail } = why(result);
      if (detail) status.append(el("div", "said-detail", detail));
      const at = document.activeElement; // disabling dropped the focus; the user may have moved on meanwhile
      if (!at || at === document.body || root.contains(at)) stop.focus();
      await refresh();
    }

    pick.addEventListener("change", () => {
      ask(); status.textContent = "";
      const company = pick.value;
      agents = [];
      pickAgent.hidden = !company;
      cut.hidden = companiesComplete;
      fill(pickAgent, "scopeStop.whole", []);
      if (company) void api.agents(company).then(got => {
        if (!live() || pick.value !== company) return;
        agents = got.rows;
        cut.hidden = companiesComplete && got.complete;
        fill(pickAgent, "scopeStop.whole", agents);
      });
    });
    pickAgent.addEventListener("change", () => { ask(); status.textContent = ""; });
    typed = () => asked?.kind === "stop" ? reason.value : given;
    draw(first);
    root.hidden = false;
    void api.companies().then(got => {
      if (!live()) return;
      companies = got.rows;
      companiesComplete = cut.hidden = got.complete;
      fill(pick, "scopeStop.team", companies);
    });
    /** The late answer to the first read; a newer read wins. */
    return (got: Latch[] | "unknown" | "off") => { if (!reads) show(got); };
  }

  /** What stands in the reason now, or still waits to be shown. */
  return { root, open, close, typed: () => typed() };
}
