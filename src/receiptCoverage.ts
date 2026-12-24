// MAL-03 c + GOZ-04 b: display of run-receipt-coverage.v1, work-session-coverage.v1
// and run-receipt-match.v1 (platform receipt-coverage.md, receipt-match.md).
// Behind the RUN_RECEIPT_USAGE client flag (OFF). Strict: an absent or malformed
// field is "unavailable", never "covered" or "matched". Amounts are labelled
// pieces (outside receipts, settled, recorded), never a run or session total,
// and no number is shown while a match is pending or in conflict.
import type { Translator } from "./i18n";

type Row = Record<string, unknown>;
const row = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);
const count = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const money = (x: unknown): x is string => typeof x === "string" && /^(0|[1-9]\d{0,39})$/.test(x);
const maybeMoney = (x: unknown): x is string | null => x === null || money(x);
const label = (x: unknown): x is string =>
  typeof x === "string" && !!x && x.length <= 160 && x.trim() === x &&
  !/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(x);
const id = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(x);

export function receiptUsageEnabled(storage?: Pick<Storage, "getItem">): boolean {
  try { return (storage ?? globalThis.localStorage)?.getItem("bv.flags.runReceiptUsage") === "1"; }
  catch { return false; }
}

export function usd(x: string) {
  const padded = x.padStart(7, "0");
  return "USD " + padded.slice(0, -6) + "." + padded.slice(-6);
}

export type RunCoverage = {
  heldCalls: number; pending: number; unpricedCalls: number;
  unpricedTokens: { inputTokens: number; outputTokens: number } | null;
  toolCharges: number; outsideMicroUsd: string | null; covered: boolean;
};

export function parseRunCoverage(x: unknown): RunCoverage | null {
  if (!row(x) || x.version !== "run-receipt-coverage.v1" || !count(x.heldCalls) || !count(x.pending) ||
      x.pending > x.heldCalls || !count(x.unpricedCalls) || !count(x.toolCharges) ||
      !maybeMoney(x.outsideMicroUsd) || typeof x.covered !== "boolean") return null;
  let unpricedTokens: RunCoverage["unpricedTokens"] = null;
  if (x.unpricedTokens !== null) {
    const t = x.unpricedTokens;
    if (!row(t) || !count(t.inputTokens) || !count(t.outputTokens)) return null;
    unpricedTokens = { inputTokens: t.inputTokens, outputTokens: t.outputTokens };
  }
  // Outside cost is unknown while any hold is open (contract).
  if (x.pending > 0 && x.outsideMicroUsd !== null) return null;
  // A covered run has nothing outside the receipts: anything else is not a covered run.
  if (x.covered && (x.pending !== 0 || x.unpricedCalls !== 0 || x.toolCharges !== 0 || x.outsideMicroUsd !== "0")) return null;
  return { heldCalls: x.heldCalls, pending: x.pending, unpricedCalls: x.unpricedCalls, unpricedTokens,
    toolCharges: x.toolCharges, outsideMicroUsd: x.outsideMicroUsd, covered: x.covered };
}

export type SessionCoverage = {
  listedRuns: number; listedSettledMicroUsd: string; heldCalls: number; pending: number;
  unpricedCalls: number; toolCharges: number; outsideMicroUsd: string | null; listedRunsCovered: boolean;
};

export function parseSessionCoverage(x: unknown): SessionCoverage | null {
  if (!row(x) || x.version !== "work-session-coverage.v1" || !count(x.listedRuns) || !money(x.listedSettledMicroUsd) ||
      !count(x.heldCalls) || !count(x.pending) || !count(x.unpricedCalls) || !count(x.toolCharges) ||
      !maybeMoney(x.outsideMicroUsd) || typeof x.listedRunsCovered !== "boolean") return null;
  if (x.listedRunsCovered && (x.listedRuns === 0 || x.pending !== 0 || x.unpricedCalls !== 0 ||
      x.toolCharges !== 0 || x.outsideMicroUsd !== "0")) return null;
  return { listedRuns: x.listedRuns, listedSettledMicroUsd: x.listedSettledMicroUsd, heldCalls: x.heldCalls,
    pending: x.pending, unpricedCalls: x.unpricedCalls, toolCharges: x.toolCharges,
    outsideMicroUsd: x.outsideMicroUsd, listedRunsCovered: x.listedRunsCovered };
}

export type MatchAgent = {
  agentId: string; settledMicroUsd: string; recordedMicroUsd: string; outsideMicroUsd: string;
  shortMicroUsd: string; matched: boolean;
};
export type RunMatch =
  | { status: "pending" | "conflict" }
  | { status: "matched" | "differs"; settledMicroUsd: string; runRecordedMicroUsd: string;
      unassignedMicroUsd: string; stepsOverRunMicroUsd: string; agents: MatchAgent[] };

export function parseRunMatch(x: unknown): RunMatch | null {
  if (!row(x) || x.version !== "run-receipt-match.v1" || !money(x.settledMicroUsd) ||
      !maybeMoney(x.runRecordedMicroUsd) || !maybeMoney(x.unassignedMicroUsd) ||
      !maybeMoney(x.stepsOverRunMicroUsd) || !Array.isArray(x.agents) || x.agents.length > 1000) return null;
  const status = x.status;
  const seen = new Set<string>();
  const agents: MatchAgent[] = [];
  let allNumbers = true;
  for (const a of x.agents) {
    if (!row(a) || !label(a.agentId) || seen.has(a.agentId) || !money(a.settledMicroUsd) ||
        !maybeMoney(a.recordedMicroUsd) || !maybeMoney(a.outsideMicroUsd) || !maybeMoney(a.shortMicroUsd) ||
        typeof a.matched !== "boolean") return null;
    seen.add(a.agentId);
    if (a.recordedMicroUsd !== null && a.outsideMicroUsd !== null && a.shortMicroUsd !== null) {
      const diff = BigInt(a.recordedMicroUsd) - BigInt(a.settledMicroUsd);
      if (diff !== BigInt(a.outsideMicroUsd) - BigInt(a.shortMicroUsd) ||
          a.matched !== (a.outsideMicroUsd === "0" && a.shortMicroUsd === "0")) return null;
    }
    if (a.recordedMicroUsd === null || a.outsideMicroUsd === null || a.shortMicroUsd === null) { allNumbers = false; continue; }
    agents.push({ agentId: a.agentId, settledMicroUsd: a.settledMicroUsd, recordedMicroUsd: a.recordedMicroUsd,
      outsideMicroUsd: a.outsideMicroUsd, shortMicroUsd: a.shortMicroUsd, matched: a.matched });
  }
  // Pending and conflict carry no comparison; the amounts are not read at all.
  if (status === "pending" || status === "conflict") return { status };
  if (status !== "matched" && status !== "differs") return null;
  if (!allNumbers || x.runRecordedMicroUsd === null || x.unassignedMicroUsd === null ||
      x.stepsOverRunMicroUsd === null) return null;
  const clean = x.unassignedMicroUsd === "0" && x.stepsOverRunMicroUsd === "0" &&
    agents.every(a => a.matched && a.outsideMicroUsd === "0" && a.shortMicroUsd === "0" && a.settledMicroUsd === a.recordedMicroUsd);
  // `matched` only for a clean run; a clean run is never `differs`.
  if ((status === "matched") !== clean) return null;
  if (status === "matched" && (x.runRecordedMicroUsd !== x.settledMicroUsd ||
      agents.reduce((n, a) => n + BigInt(a.settledMicroUsd), 0n) !== BigInt(x.settledMicroUsd))) return null;
  return { status, settledMicroUsd: x.settledMicroUsd, runRecordedMicroUsd: x.runRecordedMicroUsd,
    unassignedMicroUsd: x.unassignedMicroUsd, stepsOverRunMicroUsd: x.stepsOverRunMicroUsd, agents };
}

function counters(c: { pending: number; unpricedCalls: number; toolCharges: number; outsideMicroUsd: string | null },
  t: Translator, tokens?: RunCoverage["unpricedTokens"]) {
  const lines: string[] = [];
  if (c.pending) lines.push(t("receipt.coverage.pending", { count: String(c.pending) }));
  if (c.unpricedCalls) {
    lines.push(t("receipt.coverage.unpriced", { count: String(c.unpricedCalls) }));
    if (tokens !== undefined) lines.push(tokens
      ? t("receipt.coverage.tokens", { input: String(tokens.inputTokens), output: String(tokens.outputTokens) })
      : t("receipt.coverage.tokensUnknown"));
  }
  if (c.toolCharges) lines.push(t("receipt.coverage.tools", { count: String(c.toolCharges) }));
  lines.push(c.outsideMicroUsd === null ? t("receipt.coverage.outsideUnknown")
    : c.outsideMicroUsd === "0" ? "" : t("receipt.coverage.outside", { amount: usd(c.outsideMicroUsd) }));
  return lines.filter(Boolean);
}

export function coverageLines(c: RunCoverage | null, t: Translator): string[] {
  if (!c) return [t("receipt.coverage.unavailable")];
  if (c.covered) return [t("receipt.coverage.covered")];
  return [t("receipt.coverage.not"), ...counters(c, t, c.unpricedTokens).map(l => "  " + l)];
}

/** `total`: the session's total stands above, so the line that there is none is left out. */
export function sessionCoverageLines(c: SessionCoverage | null, t: Translator, total = false): string[] {
  if (!c) return [t("receipt.coverage.unavailable")];
  return [
    ...(total ? [] : [t("receipt.session.listed", { count: String(c.listedRuns) })]),
    t("receipt.session.settled", { amount: usd(c.listedSettledMicroUsd) }),
    c.listedRunsCovered ? t("receipt.session.covered") : t("receipt.session.notCovered"),
    ...(c.listedRunsCovered ? [] : counters(c, t).map(l => "  " + l)),
  ];
}

export function matchLines(m: RunMatch | null, t: Translator): string[] {
  if (!m) return [t("receipt.match.unavailable")];
  if (!("agents" in m)) return [m.status === "pending" ? t("receipt.match.pending") : t("receipt.match.conflict")];
  const lines = [m.status === "matched" ? t("receipt.match.matched") : t("receipt.match.differs")];
  for (const a of m.agents) {
    lines.push("• " + t("receipt.match.agent", { agent: a.agentId, settled: usd(a.settledMicroUsd), recorded: usd(a.recordedMicroUsd) }));
    if (a.outsideMicroUsd !== "0") lines.push("    " + t("receipt.match.outside", { amount: usd(a.outsideMicroUsd) }));
    if (a.shortMicroUsd !== "0") lines.push("    " + t("receipt.match.short", { amount: usd(a.shortMicroUsd) }));
  }
  if (m.unassignedMicroUsd !== "0") lines.push(t("receipt.match.unassigned", { amount: usd(m.unassignedMicroUsd) }));
  if (m.stepsOverRunMicroUsd !== "0") lines.push(t("receipt.match.stepsOver", { amount: usd(m.stepsOverRunMicroUsd) }));
  return lines;
}

/** Run detail: coverage and match lines, only for this run's own receiptUsage and only with the flag on. */
export function runReceiptExtras(runId: string, detail: unknown, t: Translator, enabled = receiptUsageEnabled()): string {
  if (!enabled || !id(runId)) return "";
  const usage = row(detail) && detail.id === runId && row(detail.receiptUsage) &&
    detail.receiptUsage.version === "run-receipts.v1" && detail.receiptUsage.runId === runId ? detail.receiptUsage : null;
  if (!usage) return "";
  // The blocks must agree with the snapshot around them, or they read as unavailable.
  const settled = usage.settled;
  const settledCalls = settled === null ? 0 : row(settled) && count(settled.calls) ? settled.calls : null;
  const settledTotal = settled === null ? "0" : row(settled) && money(settled.totalMicroUsd) ? settled.totalMicroUsd : null;
  const open = count(usage.pending) ? usage.pending : null;
  const cancelled = count(usage.cancelled) ? usage.cancelled : null;
  let coverage = parseRunCoverage(usage.coverage);
  if (coverage && (open === null || cancelled === null || settledCalls === null ||
      coverage.pending !== open || coverage.heldCalls !== open + cancelled + settledCalls)) coverage = null;
  let match = parseRunMatch(usage.match);
  if (match && (settledTotal === null || open === null ||
      ("agents" in match ? match.settledMicroUsd !== settledTotal || open > 0 : false))) match = null;
  return [...coverageLines(coverage, t), ...matchLines(match, t)].join("\n");
}

/** Session lookup: the listed-runs coverage block (never a session total). */
export function sessionReceiptExtras(sessionId: string, detail: unknown, t: Translator, enabled = receiptUsageEnabled(), total = false): string[] {
  if (!enabled || !id(sessionId) || !row(detail) || !row(detail.workSessionUsage) ||
      detail.workSessionUsage.sessionId !== sessionId) return [];
  return sessionCoverageLines(parseSessionCoverage(detail.workSessionUsage.coverage), t, total);
}
