// EK1-06: the "Models per app" block of the Approvals settings page. It stays hidden until native code
// says that this build proves which app is calling. It connects this computer, lists the connected apps
// and what each may use, adds a model and revokes one.
import type { RequestOpts } from "./client";
import type { Config } from "./config";
import { createCallerGrants, newGrant, PROVIDERS, type Grant, type GrantResult, type Installation, type Overview, type Provider } from "./caller-grants";
import { createEnrollCode, type Invoke } from "./enroll-code";
import { getLocale } from "./i18n";

type T = (key: string, vars?: Record<string, string | number>) => string;
/** `unfinished`: a key that is no longer used stands here and is not certainly closed, "try again" needs its button. */
type Me = { id: string | null; unfinished: boolean };
/** Names of companies,the same in every language. */
const MAKER: Record<Provider, string> = { FAL: "fal.ai", ELEVENLABS: "ElevenLabs", GOOGLE_TTS: "Google" };

export function mountCallerGrants(d: { t: T; cfg: Config; invoke: Invoke; current: () => boolean; /** This computer's key signs nothing any more. */ forgotten?: () => void; now?: () => number; fetchImpl?: RequestOpts["fetchImpl"] }) {
  const { t } = d;
  const now = d.now ?? Date.now;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el("div", "sheet-sec scope-stop"); // the look of its neighbour, the server's Stop
  root.hidden = true;
  let controller: AbortController | undefined;
  let code: ReturnType<typeof createEnrollCode> | undefined;

  /** Leaving the page or signing out: late answers are dropped. */
  function close() {
    controller?.abort();
    controller = undefined;
    code?.dispose();
    code = undefined;
    root.hidden = true;
    root.replaceChildren();
  }

  /** What native says of this computer. null: the switch of this build is off. */
  async function thisComputer(): Promise<Me | "unknown" | null> {
    try {
      const v = await d.invoke("computer_executor_caller") as { applicationId?: unknown; unfinished?: unknown } | null;
      return v ? { id: typeof v.applicationId === "string" ? v.applicationId : null, unfinished: v.unfinished === true } : null;
    } catch { return "unknown"; }
  }

  /** Idempotent while the page stays open. */
  function open() {
    if (controller || !d.current()) return;
    const mine = controller = new AbortController();
    const live = () => controller === mine && !mine.signal.aborted && d.current();
    void thisComputer().then(me => { if (live() && me) build(mine.signal, live, me); });
  }

  function build(signal: AbortSignal, live: () => boolean, first: Me | "unknown") {
    const api = createCallerGrants({ cfg: d.cfg, fetchImpl: d.fetchImpl, signal });
    let me = first;
    let busy = false;
    let apps: Installation[] = [];
    let asked: Grant | undefined;
    /** How often this computer got connected while the page stood open. */
    let connects = 0;
    /** Only the newest read may draw the list. */
    let reads = 0;

    const button = (label: string, run: (b: HTMLButtonElement) => void, cls = "set-btn") => {
      const b = el("button", cls, label); b.type = "button";
      b.addEventListener("click", () => { if (!busy && live()) run(b); });
      b.addEventListener("keydown", e => { if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault(); });
      return b;
    };
    const select = (label: string) => { const s = el("select"); s.setAttribute("aria-label", label); return s; };
    const input = (label: string) => {
      const n = el("input", "key-input"); n.type = "text"; n.maxLength = 64; n.autocomplete = "off"; n.spellcheck = false;
      n.placeholder = label; n.setAttribute("aria-label", label);
      return n;
    };
    const fill = (s: HTMLSelectElement, rows: Array<[string, string]>) => {
      s.replaceChildren(...rows.map(([value, label]) => { const o = el("option", undefined, label); o.value = value; return o; }));
      s.value = rows[0]?.[0] ?? "";
    };
    const when = (iso: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium" }).format(new Date(iso));
    const isMe = (id: string) => me !== "unknown" && me.id === id;
    const appName = (id: string) => {
      const a = apps.find(x => x.applicationId === id);
      if (!a) return t("callerGrants.otherApp", { id });
      return [t(`callerGrants.app.${a.app ?? "unknown"}`), a.name, isMe(id) ? t("callerGrants.here") : null].filter(Boolean).join(" · ");
    };
    const what = (g: Grant) => [MAKER[g.provider as Provider] ?? g.provider, g.model, g.voice === g.model ? null : g.voice].filter(Boolean).join(" · ");

    const head = el("div", "set-meta");
    head.append(el("b", "set-title", t("callerGrants.title")), el("span", "set-sub", t("callerGrants.note")));

    // This computer.
    const here = el("span", "set-sub");
    const connect = button(t("callerGrants.connect"), () => void code?.connect(), "set-btn primary");
    const forget = button(t("computer.work.forget"), () => void forgetHere());
    const mineRow = el("div", "scope-stop-row"); mineRow.append(here, connect, forget);
    code = createEnrollCode({ t, invoke: d.invoke, now, connected: () => { if (live()) { connects++; void changed(); } }, failed: () => { if (live()) void afterFailure(); } });
    function drawHere() {
      here.textContent = t(`callerGrants.${me === "unknown" ? "hereUnknown" : me.id ? "hereConnected" : "hereNot"}`);
      connect.hidden = me !== "unknown" && !!me.id;
      forget.hidden = me !== "unknown" && !me.id && !me.unfinished;
    }
    /** Asks native again what this computer has, and draws it. False: the page is gone. */
    async function look(): Promise<boolean> {
      const got = await thisComputer();
      if (!live()) return false;
      if (!got) { close(); return false; }
      me = got;
      drawHere();
      return true;
    }
    /** What was said before this computer changed is not true any more; forgetting writes its own words afterwards. */
    async function changed() { if (await look()) { status.textContent = ""; await refresh(); } }
    /** A try without a clear answer can have connected this computer all the same: then that is what is said. */
    async function afterFailure() {
      if (!await look() || me === "unknown" || !me.id) return;
      connects++;
      code?.reset();
      status.textContent = "";
      await refresh();
      const at = document.activeElement; // the button that was pressed is gone
      if (live() && (!at || at === document.body || at === connect)) again.focus();
    }

    // What the apps may use.
    const state = el("div", "scope-stop-list"); state.setAttribute("aria-live", "polite");
    const again = button(t("scopeStop.reload"), () => void refresh());
    const question = el("div", "scope-stop-ask"); question.setAttribute("role", "group"); question.hidden = true;
    const words = el("div", "set-title");
    const yes = button(t("callerGrants.revoke"), () => void revoke(), "kill-btn");
    let opener: HTMLElement = again;
    const no = button(t("panel.cancel"), () => { ask(); (root.contains(opener) ? opener : again).focus(); });
    const answers = el("div", "scope-stop-row"); answers.append(yes, no);
    question.append(words, el("div", "set-sub", t("callerGrants.final")), answers);

    // Another model for one app.
    const pickApp = select(t("callerGrants.pickApp"));
    const pickKind = select(t("callerGrants.pickKind"));
    fill(pickKind, PROVIDERS.map(p => [p, t(p === "FAL" ? "callerGrants.images" : "callerGrants.speech", { name: MAKER[p] })]));
    const pickModel = select(t("callerGrants.model"));
    const model = input(t("callerGrants.model"));
    const voice = input(t("callerGrants.voice"));
    const add = button(t("callerGrants.add"), () => void grant(), "set-btn primary");
    const form = el("div", "scope-stop-row"); form.setAttribute("role", "group"); form.setAttribute("aria-label", t("callerGrants.add"));
    form.append(pickApp, pickKind, pickModel, model, voice, add); form.hidden = true;
    const hint = el("div", "set-sub"); hint.hidden = true;
    const status = el("div", "set-sub"); status.setAttribute("role", "status");
    const kind = () => pickKind.value as Provider;
    let images: string[] = [];
    function drawForm() {
      pickModel.hidden = kind() !== "FAL";
      model.hidden = kind() !== "ELEVENLABS";
      voice.hidden = kind() === "FAL";
      hint.hidden = form.hidden || (kind() === "FAL" && images.length > 0);
      hint.textContent = t(kind() === "FAL" ? "callerGrants.noImages" : "callerGrants.typed", { name: MAKER[kind()] });
    }
    pickKind.addEventListener("change", () => { status.textContent = ""; drawForm(); });
    root.replaceChildren(head, mineRow, code.element, state, question, form, hint, status, again);

    function ask(g?: Grant, from: HTMLElement = again) {
      asked = g;
      question.hidden = !g;
      if (!g) return;
      status.textContent = "";
      words.textContent = t("callerGrants.ask", { model: what(g), app: appName(g.applicationId) });
      question.setAttribute("aria-label", words.textContent);
      opener = from;
      no.focus();
    }
    function draw(got: Overview | "loading" | "unknown" | "off") {
      state.replaceChildren();
      form.hidden = true;
      if (typeof got === "string") { state.append(el("div", "set-sub", t(`callerGrants.${got}`))); drawForm(); return; }
      apps = got.installations;
      images = got.imageModels;
      if (!apps.length) state.append(el("div", "set-sub", t("callerGrants.noApps")));
      else if (!got.grants.length) state.append(el("div", "set-sub", t("callerGrants.none")));
      // An app without any model is listed too: it is connected.
      for (const a of apps) {
        if (got.grants.some(g => g.applicationId === a.applicationId)) continue;
        const line = el("div", "scope-stop-row"); const about = el("div", "set-meta");
        about.append(el("b", "set-title", appName(a.applicationId)), el("span", "set-sub", t("callerGrants.nothing", { when: when(a.enrolledAt) })));
        line.append(about); state.append(line);
      }
      for (const g of got.grants) {
        const line = el("div", "scope-stop-row"); const about = el("div", "set-meta");
        about.append(el("b", "set-title", what(g)), el("span", "set-sub", t("callerGrants.since", { app: appName(g.applicationId), when: when(g.grantedAt) })));
        const end = button(t("callerGrants.revoke"), b => ask(g, b));
        end.setAttribute("aria-label", `${t("callerGrants.revoke")}: ${what(g)}, ${appName(g.applicationId)}`);
        line.append(about, end); state.append(line);
      }
      const kept = pickApp.value;
      fill(pickApp, apps.map(a => [a.applicationId, appName(a.applicationId)]));
      if (apps.some(a => a.applicationId === kept)) pickApp.value = kept;
      const keptModel = pickModel.value;
      fill(pickModel, images.map(m => [m, m]));
      if (images.includes(keptModel)) pickModel.value = keptModel;
      form.hidden = !apps.length;
      drawForm();
    }
    async function refresh() {
      const read = ++reads;
      ask();
      draw("loading");
      let got: Overview | "unknown" | "off";
      try { got = await api.overview(); } catch { got = "unknown"; }
      if (live() && read === reads) draw(got);
    }

    /** One change at a time; its answer stays readable above the new list. */
    async function change(run: () => Promise<string | (() => string)>, next: HTMLElement, after: () => Promise<void> = refresh) {
      const controls = [connect, forget, again, yes, no, add, pickApp, pickKind, pickModel, model, voice];
      busy = true;
      for (const n of controls) n.disabled = true;
      const said = await run();
      busy = false;
      if (!live()) return;
      for (const n of controls) n.disabled = false;
      await after();
      if (!live()) return;
      status.textContent = typeof said === "function" ? said() : said;
      const at = document.activeElement; // disabling dropped the focus; the user may have moved on meanwhile
      if (!at || at === document.body || root.contains(at)) {
        next.focus();
        status.scrollIntoView?.({ block: "nearest" }); // a long answer is read to its end
      }
    }
    /** What a sent change came to. A refusal for want of proof is explained by what this computer has when
     * the words are written; had it connected since the change was sent, they would be about the time before. */
    async function outcome(send: () => Promise<GrantResult>): Promise<string | (() => string)> {
      const before = connects;
      const result = await send();
      if (result !== "proof") return t(`callerGrants.${result}`);
      await look(); // a page that is gone writes nothing (change)
      return () => connects !== before ? t("callerGrants.refused")
        : me !== "unknown" && me.id ? t("callerGrants.notProved", { forget: t("computer.work.forget") })
        : t("callerGrants.noKey", { button: t("callerGrants.connect") });
    }
    async function revoke() {
      const g = asked;
      if (g) await change(() => outcome(() => api.revoke(g.id)), again);
    }
    async function grant() {
      const g = newGrant(pickApp.value, kind(), kind() === "FAL" ? pickModel.value : model.value.trim(), voice.value.trim());
      if (!g) { status.textContent = t("callerGrants.incomplete"); return; }
      await change(async () => {
        return outcome(async () => {
          const said = await api.add(g);
          if (said === "added") model.value = voice.value = "";
          return said;
        });
      }, add);
    }
    async function forgetHere() {
      code?.reset();
      await change(async () => {
        let left: unknown;
        try { left = await d.invoke("computer_executor_forget", { ts: now() }); }
        catch (e) { left = /in progress/.test(String(e)) ? "busy" : "failed"; }
        if (left === null) return ""; // the user said no
        if (["removed", "nothing", "unconfirmed"].includes(String(left))) d.forgotten?.();
        return t(`computer.work.${{ removed: "forgotten", nothing: "noKey", unconfirmed: "forgetLater", busy: "busy" }[String(left)] ?? "forgetFailed"}`);
      }, again, changed);
    }

    drawHere();
    root.hidden = false;
    void refresh();
  }

  return { root, open, close };
}
