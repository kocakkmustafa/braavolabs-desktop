// What each connected tool may cost, and an administrator's mark that one never costs anything.
// The server decides on every request who may see and set the mark (GET and PUT /marketplace/free-marks):
// 404 is a server without it, so nothing is shown; 403 is somebody who is no administrator, who sees the
// limits that are set (GET /marketplace/installed) and no button.
import { z } from "zod";
import { isolated } from "./bidi";
import { ApiError } from "./client";
import { formatUsd, type Translator } from "./i18n";

export const COST_STATES = ["limited", "billed", "free", "unmarked"] as const;
/** A press that lands this soon after the list was drawn anew was meant for what stood there before. */
export const SETTLED_MS = 500;

const common = { id: z.string().regex(/^[a-z0-9]+$/), profile: z.string().min(1) };
const marks = z.object({
  asked: z.boolean(),
  connectors: z.array(z.object({
    ...common,
    name: z.string().min(1),
    accountRevision: z.string().min(1),
    state: z.enum(COST_STATES),
    limitUsd: z.number().nullable(),
    closed: z.boolean(),
  })),
});
const limits = z.array(z.object({
  ...common,
  connector: z.object({ slug: z.string().min(1), name: z.string().min(1).optional() }),
  isEnabled: z.boolean(),
  revokedAt: z.string().nullable(),
  // The server sends a decimal as text. What is no amount fails the whole answer: it is not "no limit".
  spendCapUsd: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/).transform(Number)]).nullable(),
}));

interface Row {
  id: string;
  name: string;
  cost: string;
  closed?: boolean;
  /** Only where it can be set: whether it is set now, and the account that was seen. */
  mark?: { set: boolean; accountRevision: string };
}
/** `rule`: what the mark does on this server now; only an administrator's answer says it. */
interface View { rule?: string; rows: Row[] }

export interface ConnectorCostDeps {
  t: Translator;
  /** Bound to one sign-in. A refusal arrives as the ApiError it was. */
  send: (path: string, method?: "GET" | "PUT", body?: object) => Promise<unknown>;
  current: () => boolean;
}

export function mountConnectorCost({ t, send, current }: ConnectorCostDeps) {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => {
    const n = document.createElement(tag);
    n.textContent = text;
    return n;
  };
  const root = make("section");
  root.className = "connector-cost";
  root.hidden = true;
  const title = make("h3", t("connectorCost.title"));
  title.tabIndex = -1;
  const rule = make("p");
  const said = make("p");
  said.setAttribute("role", "status");
  const list = make("ul");
  // A key held down presses again and again, and the focus moves on to the button that came instead.
  list.onkeydown = e => { if (e.repeat && e.key === "Enter") e.preventDefault(); };
  root.append(title, make("p", t("connectorCost.intro")), rule, said, list);

  let view: View | null | "failed" = null;
  /** The connectors whose mark waits for the second press. */
  const asking = new Set<string>();
  let busy = false;
  /** An account above is being changed or read: nothing is pressed here until that is over. */
  let paused = false;
  let buttons: HTMLButtonElement[] = [];
  let drawnAt = 0;
  /** One per read; an older answer draws nothing. */
  let turn = 0;
  /** The change that is on its way; it ends with what there is to say about it. */
  let change: Promise<string> | undefined;

  const full = (name: string, profile: string) => (profile === "default" ? name : `${name} / ${profile}`);

  async function ask(): Promise<View | null> {
    try {
      const { asked, connectors } = marks.parse(await send("/marketplace/free-marks"));
      return {
        rule: t(asked ? "connectorCost.askedOn" : "connectorCost.askedOff"),
        rows: connectors.map(c => ({
          id: c.id, name: full(c.name, c.profile), closed: c.closed,
          cost: t(`connectorCost.${c.state}`, { limit: formatUsd(c.limitUsd) }),
          ...(c.state === "free" || c.state === "unmarked"
            ? { mark: { set: c.state === "free", accountRevision: c.accountRevision } } : {}),
        })),
      };
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 404) return null;
      if (status !== 403) throw error;
      const seen = limits.parse(await send("/marketplace/installed")).filter(c => c.isEnabled && !c.revokedAt);
      return { rows: seen.map(c => ({
        id: c.id, name: full(c.connector.name ?? c.connector.slug, c.profile),
        // A limit of 0 is none, as on the server.
        cost: c.spendCapUsd ? t("connectorCost.limited", { limit: formatUsd(c.spendCapUsd) }) : t("connectorCost.noLimit"),
      })) };
    }
  }

  function button(label: string, name: string, action: () => void) {
    const b = make("button", label);
    b.type = "button";
    b.className = "set-btn";
    if (name) b.setAttribute("aria-label", `${label}: ${name}`);
    // Not `disabled`: the focus stays on the button while something is on its way.
    b.setAttribute("aria-disabled", String(busy));
    b.onclick = () => { if (!busy && current() && performance.now() - drawnAt >= SETTLED_MS) action(); };
    buttons.push(b);
    return b;
  }

  function item(row: Row) {
    const li = make("li");
    li.dataset.connector = row.id;
    const name = make("strong");
    name.append(make("bdi", row.name));
    li.append(name, make("p", row.cost));
    if (row.closed) li.append(make("p", t("connectorCost.closed")));
    const { mark } = row;
    if (!mark) return li;
    if (mark.set) li.append(button(t("connectorCost.unmark"), row.name, () => void set(row, mark.accountRevision, false)));
    else if (!asking.has(row.id)) li.append(button(t("connectorCost.mark"), row.name, () => { asking.add(row.id); draw(row.id); }));
    else {
      const sure = make("p", t("connectorCost.sure"));
      sure.id = `connector-cost-${row.id}`;
      // The way back stands first, where the press before this one was made.
      const both = [
        button(t("profiles.cancel"), "", () => { asking.delete(row.id); draw(row.id); }),
        button(t("connectorCost.confirm"), row.name, () => void set(row, mark.accountRevision, true)),
      ];
      for (const b of both) b.setAttribute("aria-describedby", sure.id);
      li.append(sure, ...both);
    }
    return li;
  }

  /** `at`: the connector whose button was pressed; the keyboard goes back to it. */
  function draw(at?: string) {
    const held = !!document.activeElement && list.contains(document.activeElement);
    drawnAt = performance.now();
    root.hidden = !view || (view !== "failed" && !view.rows.length);
    buttons = [];
    const shown = view && view !== "failed" ? view : undefined;
    rule.textContent = shown?.rule ?? "";
    if (view === "failed") {
      const li = make("li");
      li.append(make("p", t("connectorCost.failed")), button(t("connectorCost.retry"), "", () => void read()));
      list.replaceChildren(li);
    } else list.replaceChildren(...(shown?.rows ?? []).map(item));
    if (!held || root.hidden) return;
    const row = ([...list.children] as HTMLElement[]).find(li => at && li.dataset.connector === at);
    (row?.querySelector("button") ?? title).focus({ preventScroll: true });
  }

  /** Nothing can be pressed: what is shown is about to be another state. */
  function hold() {
    busy = true;
    for (const b of buttons) b.setAttribute("aria-disabled", "true");
  }

  async function read(at?: string) {
    const mine = ++turn;
    hold();
    // A change on its way is waited for, whoever asks: otherwise the answer could be the one from before it.
    const words = await change;
    const next = await ask().catch(() => "failed" as const);
    if (mine !== turn || !current()) return;
    busy = paused;
    view = next;
    asking.clear();
    draw(at);
    said.textContent = words ?? (next && next !== "failed" && !next.rule ? t("connectorCost.onlyAdmin") : "");
    // The press may have been far below it.
    if (words) said.scrollIntoView({ block: "nearest" });
  }

  function set(row: Row, accountRevision: string, markedFree: boolean) {
    said.textContent = t("connectorCost.saving");
    const mine = (async () => {
      try {
        const done = await send(`/marketplace/free-marks/${row.id}`, "PUT", { markedFree, accountRevision }) as { success?: unknown } | null;
        if (done?.success !== true) throw new Error("Unexpected answer to the mark");
        return t(markedFree ? "connectorCost.marked" : "connectorCost.markGone", { name: isolated(row.name) });
      } catch (error) {
        const { status, code } = error instanceof ApiError ? error : { status: 0, code: undefined };
        return t(code === "CONNECTOR_COSTS_MONEY" ? "connectorCost.costs"
          : status === 403 ? "connectorCost.onlyAdmin"
          : status === 404 || code === "CONNECTOR_CHANGED" ? "connectorCost.changed" : "connectorCost.unconfirmed");
      }
    })();
    change = mine;
    return read(row.id).finally(() => { if (change === mine) change = undefined; });
  }

  return {
    root,
    /** The accounts above are about to change; `read` ends it. */
    hold() { paused = true; hold(); },
    read() { paused = false; return read(); },
  };
}
