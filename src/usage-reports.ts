// MAL-01: calls that apps report for budgets but whose cost the server cannot
// know, reports with a wrong cost, and reports a cap turned away. The server
// decides who may read and write (billing:budget, ADMIN and above) and what is
// valid. An unknown cost stays unknown here: it is never shown as zero.
import { ApiError, apiFetch, type RequestOpts } from "./client";
import type { Config } from "./config";

/** Build-time opt-in; the shipped default is OFF: nothing mounts and nothing is sent. */
export const usageReportsEnabled = () => import.meta.env.VITE_BRAAVO_MAL01_REPORTS === "1";

/** The server settles at most this many in one request; it is also the size of its pages. */
export const MAX_SETTLEMENTS = 100;
const MAX_MICROS = 1_000_000_000_000n; // 1,000,000 USD, the server's limit
const CALL_ID = /^[A-Za-z0-9_:.-]{1,200}$/;

export type ReportList = "waiting" | "known" | "refused";
const PATHS: Record<ReportList, string> = { waiting: "unknown-cost", known: "known-cost", refused: "refused" };
export const REFUSED_REASONS = ["tenant-daily", "member-daily", "open-unknown", "token-cap"] as const;
export type RefusedReason = typeof REFUSED_REASONS[number];

export interface ReportRow {
  callId: string; provider: string; model: string; at: string; by: string | null;
  /** null = not reported, never zero. */
  tokens: { input: string; output: string } | null;
  /** What counts now in micro-USD; null = unknown. */
  costMicros: string | null;
  /** Only for a refused report. `null` = a reason this version does not know. */
  refused?: { reason: RefusedReason | null; storedSince: boolean };
}
export interface ReportPage { rows: ReportRow[]; next: string | null }
export type SettleStatus = "settled" | "conflict" | "missing" | "known" | "unclear";
export type CorrectResult =
  | { kind: "saved" }
  /** Somebody else changed it first; nothing was written. */
  | { kind: "changed"; costMicros: string }
  | { kind: "missing" | "invalid" | "forbidden" }
  /** No clear answer: the write may or may not have happened. */
  | { kind: "unknown" };

const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const micros = (v: unknown): v is string => typeof v === "string" && /^[0-9]{1,18}$/.test(v);
const count = (v: unknown): string | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : typeof v === "string" && /^[0-9]{1,18}$/.test(v) ? v : null;

/** The typed amount in micro-USD, exact, or "empty" (never a zero) or "invalid". */
export function typedMicros(raw: string, locale = "en"): { micros: string } | "empty" | "invalid" {
  const v = raw.trim().replace(/^\$\s*/, "");
  if (!raw.trim()) return "empty";
  const m = /^(\d{1,7})(?:[.,](\d{1,6}))?$/.exec(v);
  // "1,234" (or "1.234" where the comma is the decimal sign) could mean a thousand: refused, never guessed.
  const guess = decimalSign(locale) === "," ? /^[1-9]\d{0,2}\.\d{3}$/ : /^[1-9]\d{0,2},\d{3}$/;
  if (!m || guess.test(v)) return "invalid";
  const total = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  return total > MAX_MICROS ? "invalid" : { micros: total.toString() };
}

/** Latin digits everywhere: the amounts are typed that way too. */
const decimalSign = (locale: string) =>
  new Intl.NumberFormat(locale, { numberingSystem: "latn" }).formatToParts(1.5).find(p => p.type === "decimal")?.value === "," ? "," : ".";

/** Exact dollars of a micro-USD amount in the reader's own notation: at least two decimals, never rounded. */
export function usdOf(amount: string, locale = "en"): string {
  const v = BigInt(amount), rest = (v % 1_000_000n).toString().padStart(6, "0").replace(/0{1,4}$/, "");
  return `${new Intl.NumberFormat(locale, { numberingSystem: "latn" }).format(v / 1_000_000n)}${decimalSign(locale)}${rest}`;
}

function rowOf(raw: any, list: ReportList): ReportRow {
  const at = list === "refused" ? raw?.refusedAt : raw?.receivedAt;
  if (!raw || !text(raw.callId) || !CALL_ID.test(raw.callId) || !text(raw.provider) || !text(raw.model) || !text(at) || Number.isNaN(Date.parse(at))) {
    throw new ApiError(502, "Unexpected list");
  }
  const input = count(raw.inputTokens), output = count(raw.outputTokens);
  // The newest statement counts: a correction, then a settlement, then the server's price.
  const cost = [raw.correctedCostMicros, raw.settledCostMicros, raw.costMicros].find(v => v !== null && v !== undefined);
  if (cost !== undefined && !micros(cost)) throw new ApiError(502, "Unexpected list");
  if (list === "known" && cost === undefined) throw new ApiError(502, "Unexpected list");
  return {
    callId: raw.callId, provider: raw.provider, model: raw.model, at, by: text(raw.reportedBy) ? raw.reportedBy : null,
    tokens: input !== null && output !== null ? { input, output } : null,
    costMicros: cost ?? null,
    ...(list === "refused" ? { refused: { reason: REFUSED_REASONS.includes(raw.reason) ? raw.reason as RefusedReason : null, storedSince: raw.storedSince === true } } : {}),
  };
}

export function createUsageReports(o: { cfg: Config; fetchImpl?: RequestOpts["fetchImpl"]; signal?: AbortSignal }) {
  const base = { cfg: o.cfg, fetchImpl: o.fetchImpl, signal: o.signal };

  /** ADMIN and above. Only decides what is shown; the server enforces. */
  async function allowed(): Promise<boolean> {
    const me = await apiFetch("/users/me", base);
    return me?.role === "OWNER" || me?.role === "ADMIN";
  }

  async function load(list: ReportList, after?: string): Promise<ReportPage> {
    const body = await apiFetch(`/spend/usage-reports/${PATHS[list]}${after ? `?after=${encodeURIComponent(after)}` : ""}`, base);
    if (!Array.isArray(body?.reports) || !(body.next === null || text(body.next))) throw new ApiError(502, "Unexpected list");
    return { rows: body.reports.map((r: unknown) => rowOf(r, list)), next: body.next };
  }

  /** States the real cost of many reports. One entry's refusal does not touch the others. */
  async function settle(entries: { callId: string; costMicros: string }[], reason: string):
      Promise<{ results: Map<string, SettleStatus>; remaining: number | null } | "forbidden" | "invalid"> {
    const { status, body } = await apiFetch("/spend/usage-reports/settlements", { ...base, method: "POST", raw: true,
      body: { version: "usage-report-settlements.v1", settlements: entries.map(e => ({ ...e, reason })) } }) as { status: number; body: any };
    if (status === 403) return "forbidden";
    if (status === 400) return "invalid";
    const known: Record<string, SettleStatus> = { settled: "settled", duplicate: "settled", conflict: "conflict", "unknown-report": "missing", "cost-known": "known" };
    const got = new Map<string, unknown>(status === 200 && Array.isArray(body?.results) ? body.results.map((r: any) => [r?.callId, r?.status]) : []);
    return {
      // An entry without a clear answer is said to be unclear, never saved.
      results: new Map(entries.map(e => { const s = got.get(e.callId); return [e.callId, typeof s === "string" && Object.hasOwn(known, s) ? known[s] : "unclear"]; })),
      remaining: Number.isSafeInteger(body?.remaining) && body.remaining >= 0 ? body.remaining : null,
    };
  }

  /** `seen` is the amount shown to the user: another administrator's change is not overwritten. */
  async function correct(callId: string, seen: string, costMicros: string, reason: string): Promise<CorrectResult> {
    const { status, body } = await apiFetch(`/spend/usage-reports/${encodeURIComponent(callId)}/correction`, { ...base, method: "POST", raw: true,
      body: { version: "usage-report-correction.v1", expectedCostMicros: seen, costMicros, reason } }) as { status: number; body: any };
    if ((status === 201 || status === 200) && body?.costMicros === costMicros) return { kind: "saved" };
    if (status === 409 && body?.status === "conflict" && micros(body.costMicros)) return { kind: "changed", costMicros: body.costMicros };
    if (status === 404 && body?.status === "unknown-report") return { kind: "missing" };
    if (status === 403) return { kind: "forbidden" };
    if (status === 400) return { kind: "invalid" };
    return { kind: "unknown" };
  }
  return { allowed, load, settle, correct };
}
