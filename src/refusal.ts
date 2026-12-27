// Why the server said no, in the person's words. The server sends `errorReason` (a code and its values) beside its old text;
// the sentences and what they may claim about money come from the web app (platform packages/ui/lib/refusal.ts). A code that is
// not known here, or an older server without the field, gives a general sentence with the server's own text small below it.
import { isolated } from "./bidi";
import { ApiError, AuthenticationPersistenceError } from "./client";
import { DirectApiError } from "./direct";
import { redactSummary } from "./governance";
import { formatNumber, type Translator } from "./i18n";
import type { CompareView } from "./render";

type Params = Record<string, unknown>;
export interface ErrorReason { code: string; params: Params }
/** `detail`: the text of the server, shown small below the sentence. */
export interface Said { said: string; detail?: string }

/** null: no reason was sent, or it cannot be read. */
export function readReason(value: unknown): ErrorReason | null {
  const { code, params } = (value ?? {}) as { code?: unknown; params?: unknown };
  if (typeof code !== "string" || !code) return null;
  return { code, params: params && typeof params === "object" ? params as Params : {} };
}

interface Sentence { key: string; money?: readonly string[]; count?: readonly string[]; name?: readonly string[]; detail?: true }
/** `detail`: the sentence is said of several reasons, so the server's text stays beside it. */
const SENTENCES: Readonly<Record<string, Sentence>> = {
  RUN_LIMIT_TOO_SMALL: { key: "limitTooSmall", money: ["limitUsd", "callUsd", "leftUsd", "neededUsd"] },
  MONTH_LIMIT_REACHED: { key: "monthLimit" },
  RUN_BUDGET_NO_ROOM: { key: "monthLimit" },
  // An older server also says it after an action that ran and was paid: only its text tells.
  RUN_BUDGET_EXHAUSTED: { key: "budgetUsed", detail: true },
  ACTION_OVER_BUDGET: { key: "budgetUsed", detail: true },
  RUN_COST_SHARE: { key: "costShare", money: ["costUsd", "budgetUsd"], count: ["percent"] },
  CONNECTOR_CAP_REACHED: { key: "connectorCap", detail: true },
  BUDGET_INVALID: { key: "budgetInvalid", detail: true },
  CONNECTOR_CAP_GONE: { key: "connectorGone" },
  // The work ran, or a part of it: never "start again".
  JOB_BUDGET_OVER_AFTER_WORK: { key: "afterWork", detail: true },
  RUN_BUDGET_EXHAUSTED_AFTER_ACTION: { key: "afterAction", detail: true },
  STOPPED_AFTER_WORK: { key: "stoppedAfterWork", detail: true },
  HANDOFF_INCOMPLETE: { key: "handoff", detail: true },
  "cost-limit-not-enforced": { key: "limitLost" },
  SPEND_STOPPED: { key: "limitReached" },
  RUN_LOOP_LIMIT: { key: "loopLimit" },
  SPEND_BUDGET_UNREADABLE: { key: "unreadable" },
  RUN_BUDGET_UNREADABLE: { key: "unreadable" },
  STOP_UNREADABLE: { key: "unreadable" },
  SPEND_UNAVAILABLE: { key: "unreadable" },
  OWN_KEY_NEEDED: { key: "key" },
  MEMBER_KEY_NEEDED: { key: "memberKey" },
  SPEND_PRICE_UNKNOWN: { key: "price" },
  // An older server also says it when the rules could not be read.
  TEAM_MODEL_DENIED: { key: "team", detail: true },
  TEAM_RULES_UNREADABLE: { key: "teamUnread" },
  SPEND_COMPANY_NEEDED: { key: "company" },
  SPEND_COMPANY_INACTIVE: { key: "company" },
  SPEND_COMPANY_UNKNOWN: { key: "company" },
  SPEND_COST_WAITING: { key: "costWaiting" },
  SPEND_HALTED: { key: "halted" },
  SCOPE_STOPPED: { key: "globalStop" },
  AGENT_LOCKED: { key: "agentLocked", name: ["agent"] },
  STOPPED_BY_SUPPORT: { key: "support" },
  STEP_FAILURES: { key: "failures", count: ["count"] },
  RUN_TIMED_OUT: { key: "timedOut", detail: true },
  RUN_STOPPED: { key: "stopped" },
  RUN_CHANGED: { key: "changed" },
  STEP_ATTEMPT_SUPERSEDED: { key: "changed" },
  ACTION_NOT_RUN: { key: "actionNotRun", detail: true },
  CALL_NOT_SENT: { key: "callNotSent", detail: true },
  VOICE_AGENT_DISABLED: { key: "callNotPlaced", detail: true },
  VOICE_AGENT_INACTIVE: { key: "callNotPlaced", detail: true },
  VOICE_CALL_LIMIT: { key: "callNotPlaced", detail: true },
  VOICE_QUOTA_UNREADABLE: { key: "callNotPlaced", detail: true },
  OUTSIDE_CALL_WINDOW: { key: "callNotPlaced", detail: true },
  // It may have been paid.
  SPEND_OUTCOME_UNKNOWN: { key: "outcomeUnknown", detail: true },
};
/** The sentences that go on with whose limit it is, when the server says that. */
const SCOPED = new Set(["MONTH_LIMIT_REACHED", "SPEND_STOPPED"]);
const SCOPES = new Set<unknown>(["tenant", "company", "project", "agent", "run", "job"]);

/** Sentences that say of themselves that money may have been spent. */
const SAYS_COST = new Set(["budgetInvalid", "companyPaid", "budgetUsed", "jobLimit", "unreadable", "afterWork", "afterAction", "stoppedAfterWork", "outcomeUnknown", "costShare", "loopLimit", "limitLost"]);
/** Japanese and Chinese put no space between two sentences. */
const join = (first: string, then: string): string => `${first}${first.endsWith("。") ? "" : " "}${then}`;

function sentenceOf({ code, params }: ErrorReason): Sentence | undefined {
  // A job stops at its money, or at its time, steps, tokens or retries: only the first is "raise the budget".
  if (code === "JOB_BUDGET_EXHAUSTED") return { key: params.limit === "usd" ? "budgetUsed" : "jobLimit", detail: true };
  return Object.hasOwn(SENTENCES, code) ? SENTENCES[code] : undefined;
}

/** The sentence of a code; null when there is none here, or a value it needs is missing. */
function sentence(reason: ErrorReason, t: Translator): string | null {
  const known = sentenceOf(reason);
  if (!known) return null;
  const values: Record<string, string> = {};
  for (const field of known.name ?? []) {
    const value = reason.params[field];
    if (typeof value !== "string" || !value) return null;
    values[field] = isolated(redactSummary(value));
  }
  for (const field of [...known.money ?? [], ...known.count ?? []]) {
    const value = reason.params[field];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    // Six places: an amount to raise a limit to must not be rounded down.
    values[field] = known.money?.includes(field)
      ? formatNumber(value, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 }) : formatNumber(value);
  }
  // The warning stands before the invitation to try again.
  const key = known.key === "company" && reason.params.mayHaveCost ? "companyPaid" : known.key;
  const said = t(`refusal.${key}`, values), { scope } = reason.params;
  const whole = SCOPED.has(reason.code) && SCOPES.has(scope) ? join(said, t(`refusal.of.${scope}`)) : said;
  // Something was sent or paid before this refusal.
  return reason.params.mayHaveCost && !SAYS_COST.has(key) ? join(whole, t("refusal.paidBefore")) : whole;
}

/** A text of the server and what it sent beside it. Without a text and without a known code nothing is guessed. */
export function saidText(text: string | undefined, reason: unknown, t: Translator): Said {
  const known = readReason(reason), said = known && sentence(known, t);
  const detail = redactSummary(text ?? "").trim();
  if (said) return sentenceOf(known)!.detail && detail ? { said, detail } : { said };
  const general = t(detail ? "refusal.general" : "refusal.noWords"), whole = known?.params.mayHaveCost ? join(t("refusal.paidBefore"), general) : general;
  return detail ? { said: whole, detail } : { said: whole };
}

/** An approval that was saved while the takeover behind it did not complete: that first, then why, as far as the server says it. */
export function saidHandoff(text: string | undefined, reason: unknown, t: Translator): Said {
  const first = t("refusal.handoff"), known = readReason(reason);
  if (!known && !text?.trim()) return { said: first };
  const { said, detail } = saidText(text, reason, t);
  const whole = known?.code === "HANDOFF_INCOMPLETE" ? said : join(first, said);
  return detail ? { said: whole, detail } : { said: whole };
}

/** Why a compare has no final answer. The words of a cancelled one are ours. */
export function compareFailure(v: CompareView, t: Translator): Said {
  if (v.status === "CANCELLED" || !(v.error || v.errorReason)) return { said: v.error || t("chat.empty") };
  return saidText(v.error, v.errorReason, t);
}

/** The label above a compare that has no final answer. */
export const compareStatus = (v: CompareView, t: Translator): string => v.status === "CANCELLED" ? t("chat.statusCancelled") : t("chat.statusNoFinal");

/** What the server says of a refused request; null when its body names no reason that has a sentence here, nor says that
 * earlier work may have cost money. */
export function saidReason(body: unknown, text: string, t: Translator): Said | null {
  const { errorReason, code, details } = (body ?? {}) as { errorReason?: unknown; code?: unknown; details?: { scope?: unknown } };
  // The chat refuses some calls with a SPEND_ code alone, also on an older server.
  const reason = readReason(errorReason) ?? (typeof code === "string" && code.startsWith("SPEND_") ? { code, params: { scope: details?.scope } } : null);
  return reason && (reason.params.mayHaveCost || sentence(reason, t)) ? saidText(text, reason, t) : null;
}

/** The server says that work before this refusal may have been paid. */
export const mayHaveCost = (e: unknown): boolean =>
  e instanceof ApiError && !!readReason((e.body as { errorReason?: unknown } | undefined)?.errorReason)?.params.mayHaveCost;

/** What an earlier model had answered before a Stop ended the question; null when the server sent none. */
export interface StoppedAnswer { text: string; by: string }
export function stoppedAnswer(e: unknown): StoppedAnswer | null {
  const raw = e instanceof ApiError ? (e.body as { stoppedAnswer?: { text?: unknown; provider?: unknown; model?: unknown } | null } | undefined)?.stoppedAnswer : null;
  if (typeof raw?.text !== "string" || !raw.text.trim()) return null;
  return { text: raw.text, by: [raw.provider, raw.model].filter(part => typeof part === "string" && part).join(" · ") };
}
/** As one text for the kept history, with its mark in front: it must never be read as the final answer. */
export const stoppedText = ({ text, by }: StoppedAnswer, t: Translator): string =>
  `${t("refusal.stoppedAnswer")}${by ? ` (${by})` : ""}\n${t("refusal.stoppedAnswerNote")}\n\n${text}`;

/** An error that already speaks the person's language. */
export class SaidError extends Error {}

/** How a request without a whole answer ends: the words of the web views, then those of this app's host (`api_proxy.rs`).
 * The words and not the type, because `direct.ts` keeps only the words. */
const NO_ANSWER = /^(?:TypeError: )?(?:Failed to fetch|Load failed|fetch failed|NetworkError|The network connection was lost|API (?:request|response|stream) (?:failed|timed out|too large))/i;
export function isNoAnswer(e: unknown): boolean {
  if (e instanceof ApiError || e instanceof DirectApiError) return false;
  const { name, message } = (e ?? {}) as { name?: unknown; message?: unknown };
  return name === "TimeoutError" || NO_ANSWER.test(String(message ?? e));
}

/** Any failure of a request, for a card or a line. What is no answer of a server stays as it is. */
export function saidError(e: unknown, t: Translator): Said {
  if (e instanceof SaidError) return { said: e.message };
  if (e instanceof DirectApiError) return e.message.trim() ? { said: t("refusal.provider"), detail: redactSummary(`${e.status} · ${e.message}`) }
    : { said: t("refusal.providerNoWords"), detail: String(e.status) };
  if (isNoAnswer(e)) return { said: t("refusal.noAnswer") };
  if (e instanceof AuthenticationPersistenceError) return { said: t("refusal.sessionNotSaved") };
  if (!(e instanceof ApiError)) return { said: redactSummary(String(e)) };
  if (e.translated || !e.status) return { said: redactSummary(e.message) };
  const text = e.message ? `${e.status} · ${e.message}` : String(e.status);
  return saidReason(e.body, text, t) ?? { said: t(e.serverError ? "refusal.general" : "refusal.noWords"), detail: redactSummary(text) };
}

/** Both parts as one text: the kept history and the label of the motion. */
export const wholeText = ({ said, detail }: Said): string => detail ? `${said} ${detail}` : said;
