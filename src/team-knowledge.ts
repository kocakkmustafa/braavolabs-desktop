// EKP-12: the team reads what it has approved for a company to remember: facts, events and ways of working.
// It only reads. The server decides on every request who is a member of the company and whether saved entries
// may be shown (GET /memory/options); nothing here grants anything.
import { z } from "zod";
import { ApiError, apiFetch, captureSession, isCurrentSession, type RequestOpts } from "./client";
import type { Config } from "./config";
import { getLocale, type Translator } from "./i18n";

const TIMEOUT_MS = 15_000;
/** The server sends the newest ones, never more (its memory list). */
export const SHOWN_AT_MOST = 50;
export const KINDS = ["SEMANTIC", "EPISODIC", "PROCEDURAL"] as const;
export type Kind = (typeof KINDS)[number];

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const companies = z.array(z.object({ id, name: z.string().min(1) })).max(1000);
const entries = z
  .array(z.object({ id, type: z.enum(KINDS), content: z.string(), updatedAt: z.string().datetime() }))
  .max(SHOWN_AT_MOST);

/** Only an answer about this very company that says saved entries may be read opens them. */
export function mayRead(raw: unknown, companyId: string): boolean {
  const from = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return from.version === "memory-options.v1" && from.companyId === companyId && from.read === true;
}

export interface TeamKnowledgeDeps {
  t: Translator;
  cfg: Config;
  /** Still the screen and the sign-in the section was made for. */
  current: () => boolean;
  save?: (c: Config) => void | Promise<void>;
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
  const cancel = make("button", t("panel.cancel"), "set-btn");
  cancel.type = "button";
  root.append(status, body, results, cancel);
  /** One per opening; whatever belongs to an older one draws nothing. */
  let life: AbortController | undefined;
  /** One per read; another company or another kind makes the earlier answer worthless. */
  let asked = 0;

  function button(label: string, action: () => void) {
    const b = make("button", label, "set-btn");
    b.type = "button";
    b.addEventListener("click", (e) => {
      if (!e.isTrusted || !body.contains(b)) return;
      if (!d.current()) return reset();
      action();
    });
    body.append(b);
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
    return async (path: string): Promise<unknown> => {
      here();
      const answer = await apiFetch(path, {
        cfg,
        save: d.save,
        fetchImpl: d.fetchImpl,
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

  function picker(rows: z.infer<typeof companies>, get: (path: string) => Promise<unknown>) {
    const select = (label: string, options: [string, string][]) => {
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
      });
      body.append(field);
      return field;
    };
    body.append(make("h3", t("teamKnowledge.title")), make("p", t("teamKnowledge.intro")));
    const company = select(t("panel.company"), rows.map((c) => [c.id, c.name]));
    const kind = select(t("teamKnowledge.kind"), [
      ["", t("teamKnowledge.all")],
      ...KINDS.map((k): [string, string] => [k, t(`teamKnowledge.${k}`)]),
    ]);
    button(t("teamKnowledge.show"), () => void show(get, company.value, kind.value));
  }

  async function show(get: (path: string) => Promise<unknown>, companyId: string, kind: string) {
    const mine = life;
    const ticket = ++asked;
    const stale = () => mine !== life || ticket !== asked;
    results.replaceChildren();
    status.textContent = t("panel.running");
    const query = "?companyId=" + encodeURIComponent(companyId);
    try {
      const options = await get("/memory/options" + query);
      if (stale()) return;
      if (!mayRead(options, companyId)) {
        status.textContent = t("teamKnowledge.closed");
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
        item.append(make("small", t(`teamKnowledge.${row.type}`) + " · " + day.format(new Date(row.updatedAt))), text);
        results.append(item);
      }
      if (rows.length === SHOWN_AT_MOST) results.append(make("p", t("teamKnowledge.newest", { count: SHOWN_AT_MOST })));
    } catch (error) {
      if (stale()) return;
      // Somebody who is not, or no longer, in the company is told no more than that.
      status.textContent = t(error instanceof ApiError && error.status === 404 ? "teamKnowledge.closed" : "teamKnowledge.failed");
    }
  }

  reset();
  return { root, abort: () => reset() };
}
