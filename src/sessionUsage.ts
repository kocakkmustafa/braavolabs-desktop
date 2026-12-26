import { receiptUsageEnabled, usd } from "./receiptCoverage";
import { makeT, normalizeLocale, type Translator } from "./i18n";

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
export const usageId = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

type Receipt = { runId: string; postedMicroUsd: string | null; pending: number; cancelled: number };
const unknown = { status: "unknown", totalMicroUsd: null, tokens: null, jobs: [] as Receipt[] } as const;

/** The server's own total of a closed session (`work-session-totals.v1`), the only one there is. */
export type SessionSum = { microUsd: string; calls: number; tokens: { input: number; output: number } | null; final: boolean };

/** Only a matched total that is the sum of the postings beside it; anything else stays "unknown". */
function sessionSum(v: unknown, closed: boolean, jobs: readonly Receipt[]): SessionSum | null {
  if (!closed || !record(v) || v.version !== "work-session-totals.v1" || v.status !== "matched" || typeof v.final !== "boolean" ||
      typeof v.totalMicroUsd !== "string" || !/^(0|[1-9]\d{0,38})$/.test(v.totalMicroUsd) || !count(v.calls) || jobs.some(j => j.pending)) return null;
  if (jobs.reduce((all, j) => all + BigInt(j.postedMicroUsd ?? 0), 0n) !== BigInt(v.totalMicroUsd)) return null;
  const read = v.tokens;
  if (read !== null && !(record(read) && count(read.inputTokens) && count(read.outputTokens))) return null;
  return { microUsd: v.totalMicroUsd, calls: v.calls, final: v.final, tokens: read ? { input: read.inputTokens as number, output: read.outputTokens as number } : null };
}

// One fresh authorized detail per lookup. V1 proves membership and individual
// postings only. Never merge revisions, nested model amounts or receiptUsage.
export function sessionUsage(id: string, detail: unknown) {
  if (!usageId(id) || !record(detail) || detail.id !== id) return unknown;
  const s = detail.workSessionUsage;
  if (!record(s) || s.version !== "work-session-usage.v1" || s.operation !== "replace" ||
      !usageId(s.sessionId) || !count(s.revision) || typeof s.closed !== "boolean" ||
      s.complete !== false || s.status !== "unknown" || s.totalMicroUsd !== null ||
      s.tokens !== null || !Array.isArray(s.jobs)) return unknown;
  const seen = new Set<string>();
  const jobs: Receipt[] = [];
  for (const row of s.jobs) {
    if (!record(row) || !usageId(row.runId) || seen.has(row.runId) ||
        !count(row.pending) || !count(row.cancelled)) return unknown;
    seen.add(row.runId);
    const charge = row.settled;
    let postedMicroUsd = null;
    if (charge !== null) {
      if (!record(charge) || charge.version !== "job-agent-cost.v1" || charge.runId !== row.runId ||
          charge.status !== "matched" || !count(charge.calls) || !charge.calls ||
          typeof charge.totalMicroUsd !== "string" || !/^(0|[1-9]\d{0,38})$/.test(charge.totalMicroUsd)) return unknown;
      postedMicroUsd = charge.totalMicroUsd;
    }
    jobs.push({ runId: row.runId, postedMicroUsd, pending: row.pending, cancelled: row.cancelled });
  }
  return seen.has(id) ? { ...unknown, sessionId: s.sessionId, revision: s.revision, jobs, sum: sessionSum(s.totals, s.closed, jobs) } : unknown;
}

/** The total as the server gives it, or null: the switch is off or there is none. */
export const shownSum = (view: ReturnType<typeof sessionUsage>, enabled = receiptUsageEnabled()) => enabled && "sum" in view ? view.sum : null;

/** `t`: with it the server's total is shown when there is one. */
export function sessionLines(view: ReturnType<typeof sessionUsage>, locale: string, t?: Translator, enabled = receiptUsageEnabled()) {
  const say = makeT(normalizeLocale(locale) ?? "en");
  const heading = say("usage.sessionUnknown");
  if (!("sessionId" in view)) return [heading];
  const sum = t && shownSum(view, enabled);
  const head = !sum || !t ? [heading] : [
    t("receipt.session.sum", { amount: usd(sum.microUsd), calls: String(sum.calls) }),
    sum.tokens ? t("receipt.session.tokens", { input: String(sum.tokens.input), output: String(sum.tokens.output) }) : t("receipt.session.tokensUnknown"),
    ...(sum.final ? [] : [t("receipt.session.notFinal")]),
  ];
  return [...head, view.sessionId + " · v" + view.revision, ...view.jobs.map(job => {
    const value = job.postedMicroUsd?.padStart(7, "0");
    const amount = value ? "$" + value.slice(0, -6) + "." + value.slice(-6) : "—";
    return [job.runId, say("usage.posted", { amount }), say("usage.pending", { count: String(job.pending) }),
      say("usage.cancelled", { count: String(job.cancelled) })].join(" · ");
  })];
}

/** `last`: the figures of the newest request, when it has any. `total`: the total of the chat is not known. */
export function chatUsageParts(locale: string, usage?: { inputTokens: number; outputTokens: number }): { last: string; total: string } {
  const say = makeT(normalizeLocale(locale) ?? "en");
  const total = say("usage.chatUnknown");
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens) ||
      !count(usage.inputTokens + usage.outputTokens) || !(usage.inputTokens + usage.outputTokens)) return { last: "", total };
  return { last: say("usage.lastRequest", { input: String(usage.inputTokens || "?"), output: String(usage.outputTokens || "?") }), total };
}

export function chatUsage(locale: string, usage?: { inputTokens: number; outputTokens: number }) {
  const { last, total } = chatUsageParts(locale, usage);
  return last ? last + " · " + total : total;
}
