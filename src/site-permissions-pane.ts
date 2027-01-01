/**
 * Site permissions (BIL-03) and the browser for one site (BIL-09). OFF: mounted only with
 * `bv.flags.siteRead`, and the native half and the server refuse on their own.
 *
 * Every yes is given in a native dialog or on the paired phone, never here: this screen asks,
 * lists, ends and shows what came back. A page read here is untrusted web content.
 */
import { governedBrowser, type GateFn } from "./browser";
import { fenceUntrusted, pageText, tauriBrowserDriver, type Invoke } from "./browser-pane";
import { apiFetch, listRuns } from "./client";
import type { Config } from "./config";
import { wordsFor } from "./computer-words";
import { createEnrollCode, notConnected, wantsCode } from "./enroll-code";
import { getLocale, type Translator } from "./i18n";
import { sessionUser } from "./sessions";
import { nativeSiteQuestions, openSitePermissions, SITE_READ_FLAG_KEY, type SiteContext, sitePermissionsClient } from "./site-permissions-client";

export type SitePermissions = NonNullable<Awaited<ReturnType<typeof openSitePermissions>>>;
type Held = Awaited<ReturnType<SitePermissions["held"]>>[number];
type Duration = "once" | "task" | "always";

/** One running task and the agents that work in it. */
export interface SiteRun {
  companyId: string;
  planVersion: number;
  agents: { id: string; name: string }[];
}

export interface SitePermissionsPaneDeps {
  t: Translator;
  invoke: Invoke;
  gate: GateFn;
  /** Without a context permissions can only be listed and ended. Null: switched off. */
  open(context?: SiteContext): Promise<SitePermissions | null>;
  runs(): Promise<{ id: string; label: string }[]>;
  run(id: string): Promise<SiteRun>;
  stopping?: () => boolean;
  addToMessage(text: string): void;
  /** This computer's key signs nothing any more. */
  forgotten?: () => void;
  parse?: (html: string) => Document;
  /** Tests: how often the open browser is looked at, and how often an unfinished end is tried again. */
  lookMs?: number;
  againMs?: number;
}

interface OwnBrowser {
  origin: string;
  extra: string[];
  signedIn: boolean;
  endsAt: number;
  refused: { host: string; times: number }[];
}

/** A question that waits until the person answers (platform switch APPROVALS_WAIT). Nothing else is held meanwhile. */
interface Waiting {
  decisionId: string;
  origin: string;
  duration: Duration;
  surface: "desktop" | "phone";
  /** The permissions it was asked with. Another task cannot be chosen while it waits. */
  mine: SitePermissions;
  stop: AbortController;
  /** The native dialog about it is open, or a yes was given and is being taken. */
  answering: boolean;
}

/** What a person types: an address or a bare name. The exact HTTPS origin of it, or null. */
export function siteOrigin(text: string): string | null {
  const raw = text.trim();
  if (!raw || raw.includes("*")) return null;
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  if (!URL.canParse(full)) return null;
  const url = new URL(full);
  return url.protocol === "https:" && !url.username && !url.password && url.hostname.includes(".") ? url.origin : null;
}

/** Whether a site can have a browser of its own: a name on the usual port, as the native half wants it. */
const named = (origin: string) => {
  const { hostname, port } = new URL(origin);
  return !port && !/^[\d.]+$/.test(hostname) && !hostname.startsWith("[");
};
const MAX_EXTRA = 8;

/** The agents of a run as `GET /runs/:id` gives it. Rejects when it is not a run with a plan. */
export function siteRun(run: any): SiteRun {
  if (typeof run?.companyId !== "string" || !Number.isSafeInteger(run.planVersion)) throw new Error("Unexpected run");
  const agents = new Map<string, string>();
  for (const step of Array.isArray(run.steps) ? run.steps : [])
    if (typeof step?.agentId === "string" && !agents.has(step.agentId)) agents.set(step.agentId, String(step.agent?.name ?? step.name ?? step.agentId));
  return { companyId: run.companyId, planVersion: run.planVersion, agents: [...agents].map(([id, name]) => ({ id, name })) };
}

/** The pane on the signed-in session, already asking for its list: an end that an earlier start could
 *  only save on this computer is finished then. Null while the switch is off. */
export function openSitePermissionsPane(deps: Pick<SitePermissionsPaneDeps, "t" | "invoke" | "gate" | "stopping" | "addToMessage" | "forgotten"> & { cfg: Config; save?: (c: Config) => void | Promise<void> }) {
  const { cfg, save, invoke } = deps;
  let on = false;
  try { on = globalThis.localStorage?.getItem(SITE_READ_FLAG_KEY) === "1"; } catch { /* default off */ }
  const user = on ? sessionUser(cfg.apiUrl, cfg.token) : null;
  if (!user) return null;
  const pane = createSitePermissionsPane({
    ...deps,
    open: (context) => openSitePermissions(invoke, sitePermissionsClient({ cfg, user, context, native: nativeSiteQuestions(invoke), request: { save } })),
    runs: async () => (await listRuns(cfg, { bucket: "working", limit: 50 }, { save })).items
      .filter((r) => r.status === "RUNNING")
      .map((r) => ({ id: r.id, label: [r.pipeline?.company?.name, r.pipeline?.name].filter(Boolean).join(" · ") || r.id })),
    run: async (id) => siteRun(await apiFetch(`/runs/${encodeURIComponent(id)}`, { cfg, save })),
  });
  void pane.refresh();
  return pane;
}

export function createSitePermissionsPane(deps: SitePermissionsPaneDeps) {
  const { t, invoke } = deps;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const button = (text: string, act: () => unknown, cls = "set-btn") => {
    const b = el("button", cls, text);
    b.type = "button";
    b.addEventListener("click", () => void act());
    return b;
  };
  const labelled = <E extends HTMLElement>(text: string, field: E) => {
    const label = el("label", "cp-sub", text);
    label.append(field);
    return label;
  };
  const option = (value: string, text: string) => {
    const o = el("option", undefined, text);
    o.value = value;
    return o;
  };
  const when = (ms: number) => new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" }).format(ms);

  const root = el("section", "bp-root sp-root");
  root.append(el("div", "rail-section-label", t("sites.title")), el("p", "cp-hint", t("sites.note")));

  // ── asking ──
  const runPick = el("select", "company-input");
  const agentPick = el("select", "company-input");
  const site = el("input", "company-input bp-url");
  site.type = "text"; site.placeholder = "https://"; site.dir = "ltr"; site.autocomplete = "off"; site.spellcheck = false;
  const lasts = el("select", "company-input");
  lasts.append(option("once", t("sites.once")), option("task", t("sites.task")), option("always", t("sites.always")));
  const askHere = button(t("sites.askHere"), () => ask("desktop"));
  const askPhone = button(t("sites.askPhone"), () => ask("phone"));
  const cancel = button(t("sites.cancel"), () => waiting?.abort(), "set-btn cc-stop");
  const again = button(t("sites.refresh"), () => refresh());
  const form = el("div", "cp-inline");
  form.append(labelled(t("sites.run"), runPick), labelled(t("sites.agent"), agentPick), labelled(t("sites.site"), site), labelled(t("sites.lasts"), lasts));
  const buttons = el("div", "cp-inline");
  buttons.append(askHere, askPhone, cancel, again);
  const status = el("div", "cp-sub");
  status.setAttribute("role", "status");
  const questionRow = el("div", "sp-question");
  const result = el("div", "bp-result");
  result.hidden = true;

  // ── what was given ──
  const held = el("div", "sp-held");
  const heldNote = el("p", "cp-hint", t("sites.endsAll"));

  // ── the browser for one site ──
  const own = el("div", "sp-own");
  const minutes = el("input", "company-input");
  minutes.type = "number"; minutes.min = "1"; minutes.max = "60"; minutes.value = "15";
  const extra = el("textarea", "company-input");
  extra.rows = 2; extra.dir = "ltr"; extra.spellcheck = false;
  const signIn = el("input");
  signIn.type = "checkbox";
  const ownForm = el("div", "cp-inline");
  ownForm.append(labelled(t("sites.minutes"), minutes), labelled(t("sites.extra"), extra), labelled(t("sites.signIn"), signIn));
  const ownRow = el("div");
  const ownState = el("div", "cp-sub");
  ownState.setAttribute("role", "status");
  own.append(el("div", "company-name", t("sites.ownTitle")), el("p", "cp-hint", t("sites.ownNote")), ownForm, ownRow, ownState);

  // EK1-06: a yes on this computer is signed with its key, and the server may want a code before it takes one.
  const codeBox = el("div");
  let code: ReturnType<typeof createEnrollCode> | null = null;
  const endCode = () => {
    code?.dispose();
    code = null;
    codeBox.replaceChildren();
  };

  // The way back from connecting: a build may have this pane and no other place that forgets the computer.
  const words = wordsFor(t, () => undefined);
  const forget = button(words("computer.work.forget"), () => once(async () => {
    endCode();
    let left: unknown;
    try { left = await invoke("computer_executor_forget", { ts: Date.now() }); }
    catch (e) { left = /in progress/.test(String(e)) ? "busy" : "failed"; }
    if (["removed", "nothing", "unconfirmed"].includes(String(left))) deps.forgotten?.();
    if (disposed) return;
    if (left === null) return say(""); // the user said no
    const key = { removed: "forgotten", nothing: "noKey", unconfirmed: "forgetLater", busy: "busy" }[String(left)] ?? "forgetFailed";
    say(words(`computer.work.${key}`), !["removed", "nothing"].includes(String(left)));
  }));
  const keyRow = el("div", "cp-inline");
  keyRow.append(forget);

  root.append(form, buttons, status, questionRow, codeBox, result, el("div", "company-name", t("sites.held")), heldNote, held, own, keyRow);

  let permissions: SitePermissions | null = null;
  /** The last one that was there. Ending needs no task, so it works while another one is chosen. */
  let last: SitePermissions | null = null;
  let context: SiteContext | undefined;
  /** Rises when another task or agent is chosen: an answer for the earlier one is dropped. */
  let chosen = 0;
  let plan: SiteRun | null = null;
  /** Null: not known yet, which is not the same as none. */
  let entries: Held[] | null = null;
  /** A "once" that was allowed and not read yet. */
  let single: { decisionId: string; origin: string } | null = null;
  let waiting: AbortController | null = null;
  let question: Waiting | null = null;
  let busy = false;
  let disposed = false;
  let openBrowser: OwnBrowser | null = null;
  let look: ReturnType<typeof setTimeout> | undefined;
  let later: ReturnType<typeof setTimeout> | undefined;
  /** Rises with every end: a retry for an earlier one says nothing about a later one. */
  let ends = 0;
  /** Rises with every look at the list: an older answer never replaces a newer one. */
  let looks = 0;
  let stops = 0;
  /** Puts the keyboard back on a button that was drawn again, once it may be used. */
  let refocus: (() => void) | null = null;
  /** The button that began the work: some engines take the keyboard from it as soon as it is disabled. */
  let began: Element | null = null;

  const say = (text: string, error = false) => {
    status.textContent = text;
    status.className = error ? "cp-error" : "cp-sub";
  };
  const sync = () => {
    const ready = !busy && !disposed && !question && !!context && !!permissions;
    askHere.disabled = !ready;
    askPhone.disabled = !ready || lasts.value === "always";
    cancel.hidden = !waiting;
    forget.disabled = busy || disposed;
    again.disabled = runPick.disabled = agentPick.disabled = busy || disposed || !!question;
    for (const b of [...held.querySelectorAll("button"), ...ownRow.querySelectorAll("button")]) {
      // Ending is always possible, also while a question is open.
      if (!b.hasAttribute("data-end")) b.disabled = busy || disposed;
    }
  };
  /** One thing at a time. Null when something runs already or everything is being stopped. */
  const once = async (work: () => Promise<void>) => {
    if (busy || disposed || deps.stopping?.()) return;
    busy = true;
    began = document.activeElement;
    sync();
    try {
      await work();
    } catch {
      if (!disposed) say(t("sites.failed"), true);
    } finally {
      busy = false;
      if (!disposed) sync();
      refocus?.();
      // The button that was pressed was off while the work ran, which takes the keyboard from it.
      const pressed = [askHere, askPhone, again, forget].find((b) => b === began);
      const has = document.activeElement as HTMLElement | null;
      if (!disposed && pressed && !pressed.disabled && (!has?.isConnected || has === document.body || has.hidden)) pressed.focus();
      began = null;
    }
  };

  /** An end the server has not taken yet is tried again, also after a start without a network. */
  const finishLater = (done: boolean) => {
    clearTimeout(later);
    if (done || disposed) return;
    const mine = ends;
    later = setTimeout(async () => {
      const next = await deps.open(context).catch(() => null);
      if (disposed || mine !== ends) return;
      finishLater(next?.revokesFinished === true);
      if (next?.revokesFinished && !busy) void list();
    }, deps.againMs ?? 60_000);
  };

  const connect = async () => {
    const mine = chosen;
    const before = ends;
    const next = await deps.open(context);
    if (disposed || mine !== chosen) return;
    permissions = next;
    last = next ?? last;
    if (next && before === ends) finishLater(next.revokesFinished);
  };

  const list = async () => {
    const mine = chosen;
    const at = ++looks;
    const got = await (permissions ?? last)?.held();
    if (!got || disposed || mine !== chosen || at !== looks) return;
    entries = got;
    show();
  };

  const row = (text: string, sub: string, ...acts: HTMLButtonElement[]) => {
    const line = el("div", "cp-row-between");
    const words = el("div");
    const name = el("div", "company-name", text);
    name.dir = "auto";
    words.append(name, el("div", "cp-sub", sub));
    for (const act of acts) act.setAttribute("aria-label", `${act.textContent}: ${text}`);
    const side = el("div", "cp-inline");
    side.append(...acts);
    line.append(words, side);
    return line;
  };

  /** Draws the buttons of `box` again and leaves the keyboard where it was. */
  const redraw = (box: HTMLElement, draw: () => void) => {
    const at = [...box.querySelectorAll("button")].findIndex((b) => b === document.activeElement || b === began);
    box.replaceChildren();
    draw();
    sync();
    if (at >= 0)
      refocus = () => {
        const now = [...box.querySelectorAll("button")];
        const next = now[Math.min(at, now.length - 1)] ?? again;
        if (next.disabled && busy) return; // when the work is done
        refocus = null;
        const has = document.activeElement;
        // Someone who went on meanwhile stays there.
        if (!has?.isConnected || has === document.body) next.focus();
      };
    refocus?.();
  };

  const show = () => redraw(held, () => {
    if (single) {
      const { decisionId, origin } = single;
      held.append(row(origin, t("sites.once"), button(t("sites.read"), () => read(decisionId))));
    }
    for (const e of entries ?? []) {
      const end = button(t("sites.end"), () => finish(e.decisionId), "set-btn cc-stop");
      end.setAttribute("data-end", "");
      if (!e.verified) {
        held.append(row(t("sites.unverified"), t("sites.until", { time: when(e.expiresAt) }), end));
        continue;
      }
      const forThis = !!context && !!e.check && e.companyId === context.companyId && e.agentId === context.agentId && (e.runId === null || e.runId === context.runId);
      const acts = forThis && e.now ? [button(t("sites.read"), () => read(e.decisionId)), ...(named(e.origin) ? [button(t("sites.ownOpen"), () => start(e.decisionId))] : [])] : [];
      held.append(row(e.origin, `${t(e.duration === "task" ? "sites.task" : "sites.always")} · ${forThis && !e.now ? t("sites.stale") : t("sites.until", { time: when(e.expiresAt) })}`, ...acts, end));
    }
    if (!held.childElementCount) held.append(el("p", "cp-hint", t(entries ? "sites.none" : "sites.unknown")));
    heldNote.hidden = (entries?.length ?? 0) < 2;
  });

  // ── choosing the task and the agent ──
  const choose = async () => {
    const mine = ++chosen;
    context = undefined;
    permissions = null;
    single = null;
    sync();
    if (plan && runPick.value && agentPick.value)
      context = { companyId: plan.companyId, agentId: agentPick.value, runId: runPick.value, planVersion: plan.planVersion };
    await connect();
    if (mine === chosen) await list();
  };
  const chooseRun = async () => {
    const mine = ++chosen;
    // Nothing is asked or read for the earlier task, also when this one cannot be loaded.
    context = undefined;
    permissions = null;
    single = null;
    plan = null;
    show();
    agentPick.replaceChildren();
    const id = runPick.value;
    if (id) {
      const got = await deps.run(id);
      if (disposed || mine !== chosen) return;
      plan = got;
      agentPick.append(...got.agents.map((a) => option(a.id, a.name)));
    }
    await choose();
  };
  const refresh = () => once(async () => {
    const before = runPick.value;
    const runs = await deps.runs().catch(() => null);
    if (disposed) return;
    runPick.replaceChildren(...(runs ?? []).map((r) => option(r.id, r.label)));
    if (runs?.some((r) => r.id === before)) runPick.value = before;
    say(runs && !runs.length ? t("sites.noRuns") : "");
    // What was given can be ended without a task, and without its details.
    try {
      await chooseRun().catch(async (e) => {
        await choose();
        throw e;
      });
    } finally {
      await watch();
    }
  });

  // ── asking, reading, ending ──
  const ask = (surface: "desktop" | "phone") => once(async () => {
    const mine = permissions;
    const origin = siteOrigin(site.value);
    if (!mine || !context) return;
    if (!origin) return say(t("sites.badSite"), true);
    site.value = origin;
    clear();
    endCode();
    const duration = lasts.value as Duration;
    const stop = new AbortController();
    waiting = stop;
    sync();
    say(t("sites.asking"));
    let listed = false;
    try {
      const asked = await mine.ask({ origin, duration, surface }, stop.signal);
      if (disposed || stop.signal.aborted) {
        if (asked?.waits) void mine.withdraw(asked.decisionId).catch(() => undefined);
        return;
      }
      if (!asked) return say(t(surface === "phone" ? "sites.nobodyPhone" : "sites.nobody"), true);
      if (asked.waits) {
        listed = true;
        say("");
        return wait({ decisionId: asked.decisionId, origin, duration, surface, mine, stop, answering: false });
      }
      if (surface === "desktop" && !(await mine.decide(asked.decisionId))) return say(stop.signal.aborted ? "" : t("sites.refused"));
      if (disposed || stop.signal.aborted) return;
      const yes = (await mine.claim(asked.decisionId, stop.signal)) === true;
      if (disposed || (stop.signal.aborted && duration === "once")) return;
      if (yes && duration === "once") single = { decisionId: asked.decisionId, origin };
      // Taken in the very moment of the cancel: it holds, so it is said.
      if (yes || !stop.signal.aborted) say(yes ? t("sites.granted", { origin }) : t("sites.refused"));
      listed = yes;
      show();
      // What was just said stays, also when the list cannot be read now.
      await list().catch(() => undefined);
    } catch (e) {
      if (disposed || stop.signal.aborted) return;
      // Nothing was allowed. Once connected, the person asks again.
      if (!connectFirst(e)) throw e;
    } finally {
      waiting = null;
      if (stop.signal.aborted && !disposed && !listed) say("");
      // A lost answer may have left a permission: the list knows.
      if (!listed) await list().catch(() => undefined);
    }
  });

  /** The key of this computer signs nothing yet: offers the way to connect it. False: it failed for another reason. */
  const connectFirst = (e: unknown): boolean => {
    const first = notConnected(e);
    if (!first && !wantsCode(e)) return false;
    say(t(first ? "callerGrants.hereNot" : "enroll.why"));
    code = createEnrollCode({ t, invoke, now: Date.now, connected: () => say("") });
    codeBox.append(code.element);
    if (first) void code.connect();
    else code.ask();
    return true;
  };

  // ── a question that waits ──
  const showQuestion = () => redraw(questionRow, () => {
    const q = question;
    if (!q) return;
    const acts = [button(t("sites.cancel"), () => takeBack(q), "set-btn cc-stop")];
    if (q.surface === "desktop") {
      const answer = button(t("sites.answer"), () => answerHere(q));
      answer.disabled = q.answering;
      acts.unshift(answer);
    }
    questionRow.append(row(q.origin, `${t(`sites.${q.duration}`)} · ${t(q.surface === "phone" ? "sites.waitsPhone" : "sites.waitsHere")}`, ...acts));
  });
  const wait = (q: Waiting) => {
    question = q;
    showQuestion();
    // The button that asked is off now: the keyboard goes to the question.
    refocus ??= () => {
      refocus = null;
      const has = document.activeElement;
      if (!has?.isConnected || has === document.body || has === began) [...questionRow.querySelectorAll("button")].find((b) => !b.disabled)?.focus();
    };
    void follow(q);
    if (q.surface === "desktop") void answerHere(q);
  };
  const drop = (q: Waiting) => {
    if (question !== q) return false;
    question = null;
    endCode();
    if (!disposed) showQuestion();
    return true;
  };
  /** The one place that takes the answer, wherever it was given. */
  const follow = async (q: Waiting) => {
    let got: boolean | "over";
    try {
      got = await q.mine.claim(q.decisionId, q.stop.signal);
    } catch {
      if (!drop(q)) return;
      void q.mine.withdraw(q.decisionId).catch(() => undefined);
      if (!disposed) say(t("sites.failed"), true);
      return void list().catch(() => undefined);
    }
    const open = drop(q);
    // Taken in the very moment of the cancel: a saved one holds, so it is said. One read is not used.
    if (disposed || (!open && (got !== true || q.duration === "once"))) return;
    if (got === true && q.duration === "once") single = { decisionId: q.decisionId, origin: q.origin };
    say(got === true ? t("sites.granted", { origin: q.origin }) : t(got === "over" ? "sites.over" : "sites.refused"));
    show();
    await list().catch(() => undefined);
  };
  const answerHere = async (q: Waiting) => {
    if (question !== q || q.answering || deps.stopping?.()) return;
    endCode();
    q.answering = true;
    showQuestion();
    let word: Awaited<ReturnType<SitePermissions["decide"]>> | null = null;
    try {
      word = await q.mine.decide(q.decisionId);
      if (question === q) say(word === "later" ? t("sites.later") : "");
    } catch (e) {
      if (question === q && !connectFirst(e)) say(t("sites.failed"), true);
    }
    // After a yes or a no `follow` ends it. Otherwise the person can answer again.
    if (question !== q || (word !== null && word !== "later")) return;
    q.answering = false;
    showQuestion();
  };
  /** Cancelled, stopped or closed here: the question goes with it. */
  const takeBack = (q: Waiting) => {
    if (!drop(q)) return;
    q.stop.abort();
    if (!disposed) say("");
    // Not told: it is noted, and the next look at the permissions tells the server.
    void q.mine.withdraw(q.decisionId).catch(() => undefined).then(() => (disposed ? undefined : list().catch(() => undefined)));
  };

  const clear = () => {
    result.hidden = true;
    result.replaceChildren();
  };
  const read = (decisionId: string) => once(async () => {
    const mine = permissions;
    if (!mine) return;
    clear();
    const at = stops;
    say(t("sites.reading"));
    let html: unknown;
    try {
      html = await (await mine.reader(decisionId, "dom")).read({ op: "read", what: "dom" });
    } finally {
      // One read, whatever came of it. Another page was open: nothing was read, so it is still there.
      if (single?.decisionId === decisionId && !mine.unread(decisionId)) single = null;
      if (!disposed) show();
    }
    if (disposed) return;
    if (at !== stops) return say("");
    if (typeof html !== "string") return say(t("sites.readFailed"), true);
    const page = pageText(html, deps.parse);
    const head = el("div", "cp-row-between");
    head.append(el("div", "company-name", page.title), button(t("browser.addToMessage"), () => deps.addToMessage(fenceUntrusted("", page.title, page.text))));
    result.append(el("span", "bp-untrusted mono", t("browser.untrusted")), head, el("pre", "bp-text", page.text.slice(0, 6_000) + (page.text.length > 6_000 ? "\n…" : "")));
    result.hidden = false;
    say(t("browser.readDone", { chars: String(page.text.length) }));
  });

  /** Not behind `busy`: an end must never wait for anything else. */
  const finish = async (decisionId: string) => {
    const mine = permissions ?? last;
    if (!mine || disposed) return;
    const at = ++ends;
    clear();
    if (single) {
      single = null;
      show();
    }
    try {
      const done = await mine.end(decisionId);
      if (disposed) return;
      say(t(done ? "sites.ended" : "sites.endPending"), !done);
      // One end that the server took ends all of them there, also an earlier one.
      if (done || at === ends) finishLater(done);
    } catch {
      if (!disposed) say(t("sites.endFailed"), true);
      // An earlier end may still wait for the server.
      if (at === ends) finishLater(false);
    }
    await list().catch(() => undefined);
    await watch();
  };

  // ── the browser for one site ──
  const start = (decisionId: string) => once(async () => {
    const mine = permissions;
    if (!mine) return;
    const lines = extra.value.split(/\s+/).filter(Boolean);
    const more = lines.map(siteOrigin);
    if (more.length > MAX_EXTRA) return say(t("sites.extra"), true);
    if (more.some((o) => !o || !named(o))) return say(t("sites.badSite"), true);
    say(t("sites.asking"));
    const target = await mine.target(decisionId);
    const wish = { target, minutes: Math.min(60, Math.max(1, Math.round(Number(minutes.value)) || 1)), extra: more, signIn: signIn.checked };
    const opened = await invoke("site_session_start", { wish }).catch(() => null);
    if (disposed) return;
    // Consent for a sign-in is given anew each time.
    signIn.checked = false;
    say(t(opened === true ? "sites.ownOpened" : opened === false ? "sites.refused" : "sites.ownFailed"), opened === null);
    await watch();
  });
  const go = (origin: string) => once(async () => {
    say(t("browser.working"));
    const out = await governedBrowser({ op: "navigate", url: `${origin}/` }, deps.gate, tauriBrowserDriver(invoke));
    if (disposed) return;
    if (!out.ok) return say(out.reason, true);
    say(out.result.ok ? t("browser.loaded", { url: String(out.result.value ?? origin) }) : t("sites.failed"), !out.result.ok);
  });
  const endOwn = async () => {
    await invoke("site_session_end").catch(() => say(t("sites.failed"), true));
    await watch();
  };

  let shown = "";
  /** Shows the open browser and looks again until it is gone. */
  const watch = async () => {
    clearTimeout(look);
    const got = (await invoke("site_session_state").catch(() => null)) as OwnBrowser | null;
    if (disposed) return;
    clearTimeout(look);
    openBrowser = got;
    ownForm.hidden = !!got;
    const blocked = got?.refused.length ? t("sites.blocked", { hosts: got.refused.map((r) => r.host).join(", ") }) : "";
    if (ownState.textContent !== blocked) ownState.textContent = blocked;
    const now = got ? JSON.stringify([got.origin, got.extra, got.signedIn, got.endsAt]) : "";
    if (now !== shown) {
      shown = now;
      redraw(ownRow, () => {
        if (!got) return;
        const end = button(t("sites.ownEnd"), endOwn, "set-btn cc-stop");
        end.setAttribute("data-end", "");
        ownRow.append(row([got.origin, ...got.extra].join(", "), [t("sites.until", { time: when(got.endsAt) }), ...(got.signedIn ? [t("sites.signedIn")] : [])].join(" · "), button(t("sites.ownGo"), () => go(got.origin)), end));
      });
    }
    if (got) look = setTimeout(() => void watch(), deps.lookMs ?? 2_000);
  };

  runPick.addEventListener("change", () => void once(chooseRun));
  agentPick.addEventListener("change", () => void once(choose));
  lasts.addEventListener("change", sync);
  show();

  return {
    element: root,
    refresh,
    /** For tests and for the caller's own state: the browser that is open now. */
    current: () => openBrowser,
    /** Everything is being stopped: an open question is not waited for, and what was read goes away. */
    reset() {
      stops++;
      waiting?.abort();
      if (question) takeBack(question);
      clear();
    },
    dispose() {
      disposed = true;
      waiting?.abort();
      if (question) takeBack(question);
      clearTimeout(look);
      clearTimeout(later);
      endCode();
      clear();
      sync();
    },
  };
}
