// EKP-12: the team reads what it has approved for a company to remember (facts, events and ways of working),
// and whoever the server allows writes an entry down for it. A written entry waits for a review; the yes is for
// exactly the text on the screen. The server decides on every request who is a member of the company and what
// is open (GET /memory/options); nothing here grants anything.
import { z } from "zod";
import { ApiError, apiFetch, captureSession, isCurrentSession, type RequestOpts } from "./client";
import type { Config } from "./config";
import { getLocale, type Translator } from "./i18n";

const TIMEOUT_MS = 15_000;
/** The server sends the newest ones, never more (its memory list). */
export const SHOWN_AT_MOST = 50;
export const KINDS = ["SEMANTIC", "EPISODIC", "PROCEDURAL"] as const;
export type Kind = (typeof KINDS)[number];
/** As on the web (ui/lib/agent-memory/shape.ts there). */
export const WRITE_AT_MOST = 8000;
/** A zero sign, broken halves of a character and marks that turn the reading direction: with them a text does not look like what it is. */
const HIDDEN = /[\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u;
/** A text a person may send: readable, not empty and within the limit. It is never cut or trimmed for them. */
export const sendable = (text: string): boolean => !!text.trim() && !text.includes("\0") && !HIDDEN.test(text) && text.length <= WRITE_AT_MOST;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const companies = z.array(z.object({ id, name: z.string().min(1) })).max(1000);
const entries = z
  .array(z.object({ id, type: z.enum(KINDS), content: z.string(), updatedAt: z.string().datetime() }))
  .max(SHOWN_AT_MOST);
const consent = z.strictObject({
  version: z.literal("memory-capture.v1"),
  revision: z.string().uuid().nullable(),
  state: z.string(),
  expiresAtMs: z.number().int(),
});
const kept = z.object({ memoryId: id, type: z.enum(KINDS), status: z.literal("CANDIDATE") });

/** Only an answer about this very company opens anything, and only with an outright yes. */
export function opened(raw: unknown, companyId: string): { read: boolean; write: boolean } {
  const from = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const ours = from.version === "memory-options.v1" && from.companyId === companyId;
  return { read: ours && from.read === true, write: ours && from.capture === true };
}

type Ask = (path: string, body?: object) => Promise<unknown>;

export interface TeamKnowledgeDeps {
  t: Translator;
  cfg: Config;
  /** Still the screen and the sign-in the section was made for. */
  current: () => boolean;
  fetchImpl?: RequestOpts["fetchImpl"];
}

export function mountTeamKnowledge(d: TeamKnowledgeDeps) {
  const { t, cfg } = d;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = "") => {
    const n = document.createElement(tag);
    n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const root = make("section", "", "team-knowledge");
  const status = make("p");
  status.setAttribute("role", "status");
  const body = make("div");
  const results = make("div");
  /** The form to write an entry, below the list: it stays while the same company is read again. */
  const desk = make("div");
  /** Said when the person left a text that was on its way; it stays until they keep another one. */
  const unsure = make("p");
  unsure.setAttribute("role", "status");
  const cancel = make("button", t("panel.cancel"), "set-btn");
  cancel.type = "button";
  root.append(status, body, unsure, results, desk, cancel);
  /** One per opening; whatever belongs to an older one draws nothing. */
  let life: AbortController | undefined;
  /** One per read; another company or another kind makes the earlier answer worthless. */
  let asked = 0;

  let writer: { companyId: string; box: HTMLElement } | undefined;
  /** The form whose text is on its way to the server. */
  let sending: HTMLElement | undefined;

  /** Brought into view: the place where something is said may be far from the press. */
  function say(where: HTMLElement, words: string) {
    where.textContent = words;
    if (words) where.scrollIntoView({ block: "nearest" });
  }
  /** Takes the form away. Whoever leaves a text on its way is told that it may have been kept. */
  function drop() {
    const left = writer && sending === writer.box;
    writer = undefined;
    desk.replaceChildren();
    if (left) {
      sending = undefined;
      say(unsure, t("teamKnowledge.writeFailed"));
    }
  }

  function button(label: string, action: () => void, into: HTMLElement = body) {
    const b = make("button", label, "set-btn");
    b.type = "button";
    b.addEventListener("click", (e) => {
      if (!e.isTrusted || !into.contains(b)) return;
      if (!d.current()) return reset();
      action();
    });
    into.append(b);
    return b;
  }
  function reset(message = "") {
    const ending = life;
    life = undefined;
    ending?.abort();
    asked++;
    body.replaceChildren();
    results.replaceChildren();
    cancel.hidden = true;
    status.textContent = message;
    drop();
    button(t("teamKnowledge.title"), () => void open());
  }
  cancel.addEventListener("click", (e) => {
    if (e.isTrusted) reset();
  });

  /** Every request belongs to the sign-in it was opened with; an answer for another one is thrown away. */
  function reader(mine: AbortController) {
    const owner = captureSession(cfg);
    const here = () => {
      if (mine !== life || !d.current() || !isCurrentSession(cfg, owner)) throw new Error("Inactive view");
    };
    return async (path: string, body?: object): Promise<unknown> => {
      here();
      const answer = await apiFetch(path, {
        cfg,
        fetchImpl: d.fetchImpl,
        method: body ? "POST" : "GET",
        body,
        signal: AbortSignal.any([mine.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      here();
      return answer;
    };
  }

  async function open() {
    const mine = new AbortController();
    life = mine;
    body.replaceChildren();
    cancel.hidden = false;
    status.textContent = t("panel.running");
    try {
      const get = reader(mine);
      const rows = companies.parse(await get("/companies"));
      if (!rows.length) return reset(t("teamKnowledge.noCompany"));
      status.textContent = "";
      picker(rows, get);
    } catch {
      if (mine === life) reset(t("teamKnowledge.failed"));
    }
  }

  function picker(rows: z.infer<typeof companies>, get: Ask) {
    const select = (label: string, options: [string, string][], changed?: () => void) => {
      const field = make("select");
      field.setAttribute("aria-label", label);
      for (const [value, name] of options) {
        const option = make("option", name);
        option.value = value;
        field.append(option);
      }
      // What stands below belongs to the choice made before.
      field.addEventListener("change", () => {
        asked++;
        results.replaceChildren();
        status.textContent = "";
        changed?.();
      });
      body.append(field);
      return field;
    };
    body.append(make("h3", t("teamKnowledge.title")), make("p", t("teamKnowledge.intro")));
    // A text written for one company does not go to another.
    const company = select(t("panel.company"), rows.map((c) => [c.id, c.name]), drop);
    const kind = select(t("teamKnowledge.kind"), [
      ["", t("teamKnowledge.all")],
      ...KINDS.map((k): [string, string] => [k, t(`teamKnowledge.${k}`)]),
    ]);
    button(t("teamKnowledge.show"), () => void show(get, company.value, kind.value));
  }

  async function show(get: Ask, companyId: string, kind: string) {
    const mine = life;
    const ticket = ++asked;
    const stale = () => mine !== life || ticket !== asked;
    results.replaceChildren();
    status.textContent = t("panel.running");
    const query = "?companyId=" + encodeURIComponent(companyId);
    try {
      const open = opened(await get("/memory/options" + query), companyId);
      if (stale()) return;
      if (!open.write) drop();
      else if (writer?.companyId !== companyId) {
        drop();
        writer = { companyId, box: writing(get, companyId) };
        desk.append(writer.box);
      }
      if (!open.read) {
        status.textContent = open.write ? "" : t("teamKnowledge.closed");
        return;
      }
      const rows = entries.parse(await get("/memory" + query + (kind ? "&type=" + kind : "")));
      if (stale()) return;
      const day = new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium" });
      status.textContent = rows.length ? "" : t("teamKnowledge.none");
      for (const row of rows) {
        const item = make("article");
        const text = make("p", row.content);
        text.dir = "auto";
        // A long entry scrolls in its own box: the keyboard has to get there too.
        text.tabIndex = 0;
        item.append(make("small", t(`teamKnowledge.${row.type}`) + " · " + day.format(new Date(row.updatedAt))), text);
        results.append(item);
      }
      if (rows.length === SHOWN_AT_MOST) results.append(make("p", t("teamKnowledge.newest", { count: SHOWN_AT_MOST })));
    } catch (error) {
      if (stale()) return;
      // Somebody who is not, or no longer, in the company is told no more than that, and writes nothing there.
      if (error instanceof ApiError && error.status === 404) drop();
      status.textContent = t(error instanceof ApiError && error.status === 404 ? "teamKnowledge.closed" : "teamKnowledge.failed");
    }
  }

  /** Write, look at exactly that text, keep it. It belongs to the company it was opened for and goes with it. */
  function writing(get: Ask, companyId: string) {
    const box = make("div", "", "team-knowledge-write");
    const said = make("p");
    said.setAttribute("role", "status");
    const stale = () => writer?.box !== box;

    function compose(text = "", type: Kind = "SEMANTIC", words = "") {
      box.replaceChildren(make("h3", t("teamKnowledge.write")), make("p", t("teamKnowledge.writeHelp")));
      const kind = make("select");
      kind.setAttribute("aria-label", t("teamKnowledge.kindNew"));
      for (const value of KINDS) {
        const option = make("option", t(`teamKnowledge.${value}`));
        option.value = value;
        kind.append(option);
      }
      kind.value = type;
      const field = make("textarea");
      field.setAttribute("aria-label", t("teamKnowledge.text"));
      field.dir = "auto";
      field.rows = 4;
      field.value = text;
      box.append(kind, field);
      // Filled in below, once it stands in the form: what is said has to be seen.
      said.textContent = "";
      const check = button(t("teamKnowledge.check"), () => {
        if (sendable(field.value)) confirm(field.value, kind.value as Kind);
      }, box);
      check.disabled = !sendable(field.value);
      field.addEventListener("input", () => {
        check.disabled = !sendable(field.value);
        said.textContent = "";
      });
      box.append(said);
      say(said, words);
    }

    function confirm(content: string, type: Kind) {
      const exact = make("p", content, "team-knowledge-text");
      exact.dir = "auto";
      exact.tabIndex = 0;
      box.replaceChildren(make("p", t("teamKnowledge.confirmText", { type: t(`teamKnowledge.${type}`) })), exact);
      // The way back stands first, where the press before this one was made.
      button(t("teamKnowledge.back"), () => compose(content, type), box);
      button(t("teamKnowledge.save"), () => void keep(content, type), box);
    }

    async function keep(content: string, type: Kind) {
      box.replaceChildren(said);
      unsure.textContent = "";
      say(said, t("teamKnowledge.saving"));
      sending = box;
      const scope = { version: "memory-capture.v1", companyId, origin: "manual", type };
      /** Nothing further is sent once the person has left what they said yes on. */
      const send = async (path: string, body: object) => {
        if (stale()) throw new Error("Inactive view");
        return get(path, body);
      };
      try {
        const before = consent.parse(await send("/memory/capture-consent", { ...scope, action: "STATUS" }));
        const yes = consent.parse(await send("/memory/capture-consent",
          { ...scope, action: "ACCEPT", confirmed: true, revision: before.revision, candidate: { content } }));
        if (yes.state !== "ACCEPT" || !yes.revision) throw new Error("Unexpected answer about consent");
        const stored = kept.parse(await send("/memory", { companyId, type, content, captureRevision: yes.revision }));
        if (stored.type !== type) throw new Error("Unexpected answer to a new entry");
        if (stale()) return;
        sending = undefined;
        compose("", type, t("teamKnowledge.written"));
      } catch {
        if (stale()) return;
        sending = undefined;
        compose(content, type, t("teamKnowledge.writeFailed"));
      }
    }

    compose();
    return box;
  }

  reset();
  return { root, abort: () => reset() };
}
