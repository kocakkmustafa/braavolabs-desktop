/**
 * MAL-02 (BRA-426) desktop: pre-run cost offer and explicit consent.
 *
 * The platform (#792) answers POST /pipelines/:id/cost-quote with the upper
 * limit of what a run may spend on the customer's own provider keys, and with
 * RUN_COST_CONSENT on, POST /pipelines/:id/run only starts
 * a run whose body echoes that quote as `costConsent: { quoteId, upperBoundUsd }`.
 *
 * This module is the desktop's side of that contract, fail closed:
 *  - an unknown limit is `null` and is never rendered or sent as zero; an
 *    explicit "0.000000" is a different, verified quote;
 *  - the amount is a decimal string, never a float;
 *  - consent is built only from an explicit approval of exactly the offered
 *    quote id and amount, and is refused once the offer is older than
 *    QUOTE_TTL_MS on this computer, or when anything differs from the offer;
 *  - a pipeline quote counts only for the asked pipeline, and a plan quote
 *    (POST /jobs/cost-quote, `pipelineId: null`) only for the asked plan hash;
 *  - a stale/required answer from the server is surfaced with its fresh quote
 *    for a new, separate approval; it is never re-approved automatically.
 *
 * Desktop flag `bv.flags.runCostConsent` (OFF), or a build with VITE_BRAAVO_RUN_COST_CONSENT=1. Nothing here calls a provider
 * or spends anything; the only requests are the quote (read only) and the run
 * start the caller asked for.
 */
import { readReason } from "./refusal";
import { apiFetch, type RawResult } from "./client";
import type { Config } from "./config";

export const RUN_COST_CONSENT_FLAG_KEY = "bv.flags.runCostConsent";
/**
 * How long an offer stays open, counted from its arrival: the least the server gives a quote. A wrong computer clock
 * cannot block an approval this way, and the server decides about its own `validUntil`.
 */
export const QUOTE_TTL_MS = 5 * 60_000;
export const RUN_COST_QUOTE_VERSION = "run-cost-quote.v1";

export interface FlagStorage { getItem(key: string): string | null }

/** Only the literal "1" enables the surface, in the build or on this computer. Missing or unreadable storage = off. */
export function isRunCostConsentEnabled(storage?: FlagStorage): boolean {
  if (import.meta.env.VITE_BRAAVO_RUN_COST_CONSENT === "1") return true;
  try {
    const s = storage ?? (globalThis as { localStorage?: FlagStorage }).localStorage;
    return s?.getItem(RUN_COST_CONSENT_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

export type CostBoundStatus = "verified" | "unverified" | "unbounded";

export interface RunCostQuote {
  version: typeof RUN_COST_QUOTE_VERSION;
  /** null for a plan quote: its pipeline is created by the start. */
  pipelineId: string | null;
  /** Only on a plan quote. */
  planHash?: string;
  status: CostBoundStatus;
  /** Decimal USD string with 6 places, only when status is "verified". */
  upperBoundUsd: string | null;
  taskBudgetUsd: string | null;
  enforcedBy: "provider-spend-cap" | null;
  unverifiedReasons: string[];
  quoteId: string;
}

/** What the quote was asked for: one pipeline, or one previewed plan. */
export type QuoteSubject = string | { planHash: string };

export interface RunCostConsent { quoteId: string; upperBoundUsd: string | null }

const DECIMAL = /^\d{1,12}\.\d{6}$/;
const QUOTE_ID = /^[0-9a-f]{64}$/;
const REASON = /^[a-z0-9][a-z0-9-]{0,80}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** UTC ISO time to ms; NaN for anything else, a day that does not exist included. */
function instantMs(value: unknown): number {
  if (typeof value !== "string" || !INSTANT.test(value)) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : Number.NaN;
}

function subjectMatches(q: Record<string, unknown>, asked?: QuoteSubject): boolean {
  if (asked !== undefined && typeof asked !== "string") return q.pipelineId === null && !!asked.planHash && q.planHash === asked.planHash;
  return typeof q.pipelineId === "string" && !!q.pipelineId && q.planHash === undefined && (asked === undefined || q.pipelineId === asked);
}

/** Strict parse of the server quote. Anything off-contract is rejected (null), never repaired. */
export function parseRunCostQuote(raw: unknown, asked?: QuoteSubject): RunCostQuote | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const q = raw as Record<string, unknown>;
  if (q.version !== RUN_COST_QUOTE_VERSION) return null;
  if (!subjectMatches(q, asked)) return null;
  if (q.validUntil !== undefined && Number.isNaN(instantMs(q.validUntil))) return null;
  if (q.status !== "verified" && q.status !== "unverified" && q.status !== "unbounded") return null;
  if (typeof q.quoteId !== "string" || !QUOTE_ID.test(q.quoteId)) return null;
  const upper = q.upperBoundUsd;
  const budget = q.taskBudgetUsd;
  if (upper !== null && (typeof upper !== "string" || !DECIMAL.test(upper))) return null;
  if (budget !== null && (typeof budget !== "string" || !DECIMAL.test(budget))) return null;
  if (!Array.isArray(q.unverifiedReasons) || q.unverifiedReasons.length > 32
    || q.unverifiedReasons.some(r => typeof r !== "string" || !REASON.test(r))) return null;
  // Status and amounts must agree; a mixed answer is not an offer.
  if (q.status === "verified" && (upper === null || upper !== budget || q.enforcedBy !== "provider-spend-cap" || q.unverifiedReasons.length)) return null;
  if (q.status === "unverified" && (upper !== null || budget === null || q.enforcedBy !== null || !q.unverifiedReasons.length)) return null;
  if (q.status === "unbounded" && (upper !== null || budget !== null || q.enforcedBy !== null || q.unverifiedReasons.length)) return null;
  return {
    version: RUN_COST_QUOTE_VERSION, pipelineId: q.pipelineId as string | null, status: q.status, upperBoundUsd: upper,
    taskBudgetUsd: budget, enforcedBy: q.enforcedBy as RunCostQuote["enforcedBy"],
    unverifiedReasons: [...(q.unverifiedReasons as string[])], quoteId: q.quoteId,
    ...(typeof q.planHash === "string" ? { planHash: q.planHash } : {}),
  };
}

/** `{ quote, consentRequired }` as the quote routes answer it, for exactly the asked subject. */
export function parseQuoteAnswer(raw: unknown, asked: QuoteSubject, fetchedAt: number): { offer: CostOffer; consentRequired: boolean } | null {
  const body = raw as { quote?: unknown; consentRequired?: unknown } | null | undefined;
  const quote = parseRunCostQuote(body?.quote, asked);
  if (!quote || typeof body?.consentRequired !== "boolean") return null;
  return { offer: { quote, fetchedAt }, consentRequired: body.consentRequired };
}

/**
 * The value of the budget field as the number the server takes, or null when it is not one positive
 * amount with at most 6 decimals. Counted in micro-USD: an amount that a number cannot carry exactly
 * to the server is refused, not rounded.
 */
export function parseRunBudget(text: string): { maxUsd: number } | null {
  const m = /^(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/.exec(text);
  if (!m) return null;
  const micros = Number(m[1] + (m[2] ?? "").padEnd(6, "0"));
  const maxUsd = Number(text);
  if (micros <= 0 || !Number.isSafeInteger(micros) || Math.round(maxUsd * 1e6) !== micros) return null;
  return { maxUsd };
}

/** "5.000000" → "5.00", "0.012500" → "0.0125". String arithmetic only. */
export function formatUsdDecimal(value: string): string {
  if (!DECIMAL.test(value)) throw new Error("Invalid USD amount");
  const [whole, frac] = value.split(".");
  const trimmed = frac.replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${trimmed}`;
}

/**
 * Shows an ASCII amount from formatUsdDecimal with the locale's own group and
 * decimal separators, by string arithmetic (no float): "1234.50" in de is
 * "1.234,50", so a decimal point is never mistaken for a thousands separator.
 */
export function localizeDecimal(ascii: string, locale: string): string {
  const m = /^(\d+)\.(\d+)$/.exec(ascii);
  if (!m) throw new Error("Invalid USD amount");
  let group = ",";
  let decimal = ".";
  try {
    const parts = new Intl.NumberFormat(locale, { useGrouping: true }).formatToParts(12345.6);
    group = parts.find(p => p.type === "group")?.value ?? group;
    decimal = parts.find(p => p.type === "decimal")?.value ?? decimal;
  } catch { /* unknown locale: keep ASCII separators */ }
  return m[1].replace(/\B(?=(\d{3})+$)/g, group) + decimal + m[2];
}

export interface CostOffer {
  quote: RunCostQuote;
  /** When the quote was received (ms); see offerExpiresAt. */
  fetchedAt: number;
}

/** What the screen shows. `amount` is null unless the limit is verified; null is never zero. */
export interface OfferView {
  kind: CostBoundStatus;
  amount: string | null;
  /** The task budget as set when it is not a verified limit; informational only. */
  setBudget: string | null;
  reasons: string[];
}

export function offerView(offer: CostOffer): OfferView {
  const { quote } = offer;
  return {
    kind: quote.status,
    amount: quote.status === "verified" && quote.upperBoundUsd !== null ? formatUsdDecimal(quote.upperBoundUsd) : null,
    setBudget: quote.status === "unverified" && quote.taskBudgetUsd !== null ? formatUsdDecimal(quote.taskBudgetUsd) : null,
    reasons: quote.unverifiedReasons,
  };
}

export function offerExpiresAt(offer: CostOffer): number {
  return offer.fetchedAt + QUOTE_TTL_MS;
}

export function isOfferExpired(offer: CostOffer, now: number): boolean {
  return !Number.isFinite(now) || !Number.isFinite(offer.fetchedAt) || now < offer.fetchedAt || now >= offerExpiresAt(offer);
}

export type ConsentRefusal = "not-approved" | "expired" | "mismatch";

/**
 * The approval the person gave: the literal `true` plus the exact quote id and
 * amount shown on the screen they approved. Anything else is no consent.
 */
export interface Approval { approved: boolean; quoteId: string; upperBoundUsd: string | null }

export function buildConsent(offer: CostOffer, approval: Approval, now: number):
  { ok: true; consent: RunCostConsent } | { ok: false; reason: ConsentRefusal } {
  if (approval.approved !== true) return { ok: false, reason: "not-approved" };
  if (isOfferExpired(offer, now)) return { ok: false, reason: "expired" };
  if (approval.quoteId !== offer.quote.quoteId || approval.upperBoundUsd !== offer.quote.upperBoundUsd) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true, consent: { quoteId: offer.quote.quoteId, upperBoundUsd: offer.quote.upperBoundUsd } };
}

type Net = { cfg: Config; save?: (c: Config) => void | Promise<void>; fetchImpl?: (url: string, init?: any) => Promise<any>; signal?: AbortSignal };

const pipelinePath = (id: string) => `/pipelines/${encodeURIComponent(id)}`;

export type QuoteResult =
  | { ok: true; offer: CostOffer; consentRequired: boolean }
  | { ok: false; reason: "unavailable" | "malformed" };

/** Read-only: no quota claim, no Run, no provider call. */
export async function fetchRunCostQuote(o: Net & { pipelineId: string; budget?: unknown; now?: () => number }): Promise<QuoteResult> {
  let res: RawResult;
  try {
    res = await apiFetch(`${pipelinePath(o.pipelineId)}/cost-quote`, {
      cfg: o.cfg, save: o.save, fetchImpl: o.fetchImpl, signal: o.signal, method: "POST", raw: true,
      body: o.budget === undefined ? {} : { budget: o.budget },
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (res.status !== 200) return { ok: false, reason: "unavailable" };
  const answer = parseQuoteAnswer(res.body, o.pipelineId, (o.now ?? Date.now)());
  return answer ? { ok: true, ...answer } : { ok: false, reason: "malformed" };
}

export type StartOutcome =
  | { status: "started"; run: unknown }
  | { status: "declined" }
  | { status: "refused"; reason: ConsentRefusal }
  /** The server's quote changed (or consent was missing): show `offer` again for a new approval. */
  | { status: "reoffer"; offer: CostOffer | null }
  | { status: "quote-failed"; reason: "unavailable" | "malformed" }
  | { status: "failed"; httpStatus: number };

export interface StartDeps extends Net {
  pipelineId: string;
  budget?: unknown;
  /** The run request's own `input`, passed through unchanged. */
  input?: unknown;
  /** Shows the offer and returns the person's approval, or null when they decline or close it. */
  ask: (view: OfferView, offer: CostOffer) => Promise<Approval | null>;
  /** The fresh offer of a `reoffer` answer: it is shown instead of asking for another quote. It still needs its own approval. */
  offer?: CostOffer;
  /** Read right before the start is sent; false (sign-out, stop-all, other company) = declined, nothing sent. */
  current?: () => boolean;
  now?: () => number;
}

/**
 * Quote → explicit approval → start with that exact consent. With the server
 * flag off (consentRequired=false) the start is sent without costConsent, as
 * before, and no approval is asked for.
 */
export async function startRunWithConsent(d: StartDeps): Promise<StartOutcome> {
  const now = d.now ?? Date.now;
  const q: QuoteResult = d.offer
    ? d.offer.quote.pipelineId === d.pipelineId ? { ok: true, offer: d.offer, consentRequired: true } : { ok: false, reason: "malformed" }
    : await fetchRunCostQuote({ ...d, now });
  if (!q.ok) return { status: "quote-failed", reason: q.reason };
  let costConsent: RunCostConsent | undefined;
  if (q.consentRequired) {
    const approval = await d.ask(offerView(q.offer), q.offer);
    if (!approval) return { status: "declined" };
    const built = buildConsent(q.offer, approval, now());
    if (!built.ok) return { status: "refused", reason: built.reason };
    costConsent = built.consent;
  }
  if (d.current && !d.current()) return { status: "declined" };
  // /paired-review is not started from here: the native side reads its own quote and sends the
  // consent itself (src-tauri/src/api_proxy/owner/enroll.rs, RequestReview).
  const path = `${pipelinePath(d.pipelineId)}/run`;
  const body: Record<string, unknown> = {
    ...(d.budget === undefined ? {} : { budget: d.budget }),
    ...(d.input === undefined ? {} : { input: d.input }),
    ...(costConsent ? { costConsent } : {}),
  };
  let res: RawResult;
  try {
    res = await apiFetch(path, { cfg: d.cfg, save: d.save, fetchImpl: d.fetchImpl, signal: d.signal, method: "POST", raw: true, paid: true, body });
  } catch {
    return { status: "failed", httpStatus: 0 };
  }
  if (res.status >= 200 && res.status < 300) return { status: "started", run: res.body };
  const b = res.body as { code?: unknown; errorReason?: unknown; details?: { quote?: unknown } } | null;
  if (res.status === 409 && (b?.code === "cost-consent-stale" || b?.code === "cost-consent-required")) {
    const fresh = parseRunCostQuote(b.details?.quote, d.pipelineId);
    return { status: "reoffer", offer: fresh ? { quote: fresh, fetchedAt: now() } : null };
  }
  // Refusals about an earlier start whose answer was lost: that run may exist, so this is not "nothing was started".
  const mayHaveStarted = ["REQUEST_RUNNING", "REQUEST_RESULT_GONE", "REQUEST_OUTCOME_UNKNOWN"].includes(String(b?.code)) || !!readReason(b?.errorReason)?.params.mayHaveCost;
  return { status: "failed", httpStatus: mayHaveStarted ? 0 : res.status };
}
