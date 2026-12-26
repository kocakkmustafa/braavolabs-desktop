/**
 * OTO-02: an approval waits until a person decides. A yes first opens the card (`POST /approvals/:id/open`): the server says how it
 * stands now and gives a short window for exactly this yes. If anything differs nothing is sent, the card is shown as it is now, and
 * the person presses again. A no and an answer to a question never come through here. The web, the phone and the command line carry
 * the same rules.
 */
import type { PlatformApproval } from "./inbox";

export interface OpenedApproval { card: PlatformApproval; shown: string; changed: boolean; window: string | null; blocked: string | null }
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const WORDS = "inbox.waiting.";

/** Null: not an answer this version can read, so nothing is sent. */
export function parseOpened(raw: unknown, id: string): OpenedApproval | null {
  if (!isObj(raw) || !isObj(raw.card) || raw.card.id !== id || typeof raw.changed !== "boolean" || typeof raw.shown !== "string" || !raw.shown) return null;
  const blocked = raw.blocked ?? null;
  if (blocked !== null && (typeof blocked !== "string" || !blocked)) return null;
  return { card: raw.card as unknown as PlatformApproval, shown: raw.shown, changed: raw.changed, blocked, window: typeof raw.window === "string" && raw.window ? raw.window : null };
}

/** What it asked about is gone: the server closes the card, at once or a little later. */
const CLOSED = new Set(["run_over", "workspace_gone", "connection_gone", "step_gone", "takeover_gone"]);
const STAYS = new Set(["plan_changed", "connection_changed", "asks_off", "not_yours", "other_device"]);
export const isClosed = (blocked: string): boolean => CLOSED.has(blocked);
/** Why only a no is possible now. A value this version does not know has the general sentence. */
export const blockedKey = (value: string): string => WORDS + (CLOSED.has(value) || STAYS.has(value) ? value : "onlyNo");
/** Why the server closed a card that nobody decided; null for every other card. */
export function goneKey(card: { gone?: unknown; decidedBy?: unknown }): string | null {
  if (typeof card.gone !== "string" || !card.gone || (card.decidedBy ?? null) !== null) return null;
  return WORDS + (CLOSED.has(card.gone) || card.gone === "program_deadline" ? card.gone : "goneOther");
}

/** Answers (409) after which the card is still open and nothing was sent. */
const STILL_OPEN = new Map([["APPROVAL_CHANGED", "changed"], ["APPROVAL_WINDOW_OVER", "openAgain"], ["APPROVAL_OPEN_AGAIN", "openAgain"], ["RUN_BUDGET_NO_ROOM", "noRoom"], ["RUN_BUDGET_UNREADABLE", "openAgain"]]);
export function stillOpenKey(code: unknown): string | null {
  const word = typeof code === "string" ? STILL_OPEN.get(code) : undefined;
  return word ? WORDS + word : null;
}
export const CHANGED = WORDS + "changed";
export const OPEN_AGAIN = WORDS + "openAgain";

/** Everything of a card a person reads or signs. For a card that came without `shown`: the server cannot compare it then. */
const READ = ["type", "description", "descriptionCut", "amountUsd", "metadata", "details", "artifact", "additionalText", "outsideAsk", "controlReview"] as const;
const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
  : isObj(v) ? Object.fromEntries(Object.keys(v).filter(k => v[k] !== undefined && v[k] !== null).sort().map(k => [k, stable(v[k])])) : v;
export const reading = (a: PlatformApproval): string => JSON.stringify(stable(Object.fromEntries(READ.map(k => [k, a[k]]))));

/** Since when a card without an end waits; only the end an outside program set itself is named. Empty for every other card. */
export function waitingLines(a: PlatformApproval, t: (key: string, values?: Record<string, string | number>) => string, locale: string): string[] {
  if (a.openEnded !== true) return [];
  const line = (key: string, iso: unknown) => typeof iso === "string" && Number.isFinite(Date.parse(iso))
    ? [t(WORDS + key, { value: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) })] : [];
  return [...line("since", a.createdAt), ...(a.type === "OUTSIDE_ASK" ? line("programUntil", a.expiresAt) : [])];
}
