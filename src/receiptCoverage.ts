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

export type RunCauses = {
  status: "none" | "expected" | "unexplained" | "unknown";
  toolMicroUsd: string | null; unpricedMicroUsd: string | null; unexplainedMicroUsd: string | null;
  modelStatus: "matched" | "differs" | "unknown";
  models: (Amounts & { agentId: string; model: string })[];
  others: { agentId: string; otherMicroUsd: string }[];
  /** Settled per agent over its models: only checked against the match block, never shown. */
  settled: Map<string, bigint>;
  manager: { ownMicroUsd: string; runLevelMicroUsd: string } | null;
};
type Amounts = { settledMicroUsd: string; recordedMicroUsd: string; outsideMicroUsd: string; shortMicroUsd: string };
const model = (x: unknown): x is string => typeof x === "string" && x.length <= 256 && label(x.slice(0, 160)) && label(x.slice(-160));

export function parseRunCauses(x: unknown): RunCauses | null {
  if (!row(x) || x.version !== "run-receipt-causes.v1" || !maybeMoney(x.toolMicroUsd) || !maybeMoney(x.unpricedMicroUsd) ||
      !maybeMoney(x.unexplainedMicroUsd) || !Array.isArray(x.agents) || x.agents.length > 1000) return null;
  const { status, modelStatus } = x;
  if (status !== "none" && status !== "expected" && status !== "unexplained" && status !== "unknown") return null;
  if (modelStatus !== "matched" && modelStatus !== "differs" && modelStatus !== "unknown") return null;
  if ((status === "unknown") !== (x.unexplainedMicroUsd === null)) return null;
  if ((status === "unexplained") !== (x.unexplainedMicroUsd !== null && x.unexplainedMicroUsd !== "0")) return null;
  if (status !== "unknown" && (x.toolMicroUsd === null || x.unpricedMicroUsd === null)) return null;
  // "none" names no amount and "expected" names at least one; anything else explains nothing.
  if ((status === "none" || status === "expected") &&
      (status === "none") !== (x.toolMicroUsd === "0" && x.unpricedMicroUsd === "0")) return null;
  // Cost on no record is cost on no model.
  if (status === "unexplained" && modelStatus === "matched") return null;
  const models: RunCauses["models"] = [];
  const others: RunCauses["others"] = [];
  const settled = new Map<string, bigint>();
  const seen = new Set<string>();
  for (const a of x.agents as unknown[]) {
    if (!row(a) || !label(a.agentId) || seen.has(a.agentId) || !Array.isArray(a.models) || !maybeMoney(a.otherMicroUsd)) return null;
    if (modelStatus === "matched" && a.otherMicroUsd === null) return null;
    seen.add(a.agentId);
    const names = new Set<string>();
    let paid = BigInt(0);
    for (const m of a.models as unknown[]) {
      if (!row(m) || !model(m.model) || names.has(m.model) || !money(m.settledMicroUsd) || !maybeMoney(m.recordedMicroUsd) ||
          !maybeMoney(m.outsideMicroUsd) || !maybeMoney(m.shortMicroUsd)) return null;
      names.add(m.model);
      paid += BigInt(m.settledMicroUsd);
      if (m.recordedMicroUsd === null || m.outsideMicroUsd === null || m.shortMicroUsd === null) {
        if (modelStatus === "matched") return null;
        continue;
      }
      if (BigInt(m.recordedMicroUsd) - BigInt(m.settledMicroUsd) !== BigInt(m.outsideMicroUsd) - BigInt(m.shortMicroUsd)) return null;
      if (modelStatus === "matched" && (m.outsideMicroUsd !== "0" || m.shortMicroUsd !== "0")) return null;
      models.push({ agentId: a.agentId, model: m.model, settledMicroUsd: m.settledMicroUsd, recordedMicroUsd: m.recordedMicroUsd,
        outsideMicroUsd: m.outsideMicroUsd, shortMicroUsd: m.shortMicroUsd });
    }
    settled.set(a.agentId, paid);
    if (a.otherMicroUsd !== null) others.push({ agentId: a.agentId, otherMicroUsd: a.otherMicroUsd });
  }
  let manager: RunCauses["manager"] = null;
  if (x.manager !== null) {
    const m = x.manager;
    if (!row(m) || !label(m.agentId) || !maybeMoney(m.ownMicroUsd) || !money(m.runLevelMicroUsd)) return null;
    if (m.ownMicroUsd !== null) manager = { ownMicroUsd: m.ownMicroUsd, runLevelMicroUsd: m.runLevelMicroUsd };
  }
  return { status, toolMicroUsd: x.toolMicroUsd, unpricedMicroUsd: x.unpricedMicroUsd, unexplainedMicroUsd: x.unexplainedMicroUsd,
    modelStatus, models, others, manager, settled };
}

/**
 * Causes are read only beside a finished comparison, and only when they agree with it. Null = nothing usable.
 * `rounded`: calls without a known price; the estimate of each one can round by one micro.
 */
function agreeingCauses(match: RunMatch | null, sent: unknown, rounded: number): RunCauses | null {
  const causes = parseRunCauses(sent);
  if (!causes || !match || !("agents" in match)) return null;
  const paid = new Map(match.agents.map(a => [a.agentId, BigInt(a.settledMicroUsd)]));
  const agents = new Set([...paid.keys(), ...causes.settled.keys()]);
  for (const agent of agents) if ((paid.get(agent) ?? BigInt(0)) !== (causes.settled.get(agent) ?? BigInt(0))) return null;
  // "Matched" leaves no recorded cost unnamed: the models and the cost without a model are the agent's recorded cost.
  if (causes.modelStatus === "matched") {
    for (const agent of agents) {
      const recorded = match.agents.find(a => a.agentId === agent)?.recordedMicroUsd ?? "0";
      const named = [...causes.models.filter(m => m.agentId === agent).map(m => m.recordedMicroUsd),
        ...causes.others.filter(o => o.agentId === agent).map(o => o.otherMicroUsd)].reduce((n, v) => n + BigInt(v), BigInt(0));
      const gap = named - BigInt(recorded);
      if (gap < BigInt(0) || gap > BigInt(rounded)) return null;
    }
  }
  return causes;
}

function amountLines(name: string, a: Amounts, t: Translator): string[] {
  const lines = ["• " + t("receipt.match.agent", { agent: name, settled: usd(a.settledMicroUsd), recorded: usd(a.recordedMicroUsd) })];
  if (a.outsideMicroUsd !== "0") lines.push("    " + t("receipt.match.outside", { amount: usd(a.outsideMicroUsd) }));
  if (a.shortMicroUsd !== "0") lines.push("    " + t("receipt.match.short", { amount: usd(a.shortMicroUsd) }));
  return lines;
}

/** Why recorded cost is not the receipts, and the same comparison model by model. Null = the server sent something unreadable. */
export function causeLines(c: RunCauses | null, differs: boolean, t: Translator): string[] {
  // Without a difference there is no reason to miss.
  const reason = differs ? [t("receipt.causes.unknown")] : [];
  if (!c) return [...reason, t("receipt.models.unknown")];
  const lines: string[] = [];
  if (c.status === "unknown") lines.push(...(differs ? reason : [t("receipt.causes.unsure")]));
  if (c.status === "none") lines.push(...reason);
  // Rounding can leave a priced call beside equal totals: then there is no difference to explain.
  if (c.status === "expected" && differs) lines.push(t("receipt.causes.expected"));
  if (c.status === "unexplained" && c.unexplainedMicroUsd !== null) {
    lines.push(t("receipt.causes.unexplained", { amount: usd(c.unexplainedMicroUsd) }));
  }
  if (c.toolMicroUsd !== null && c.toolMicroUsd !== "0") lines.push("  " + t("receipt.causes.tools", { amount: usd(c.toolMicroUsd) }));
  if (c.unpricedMicroUsd !== null && c.unpricedMicroUsd !== "0") {
    lines.push("  " + t("receipt.causes.unpriced", { amount: usd(c.unpricedMicroUsd) }));
  }
  lines.push(t(`receipt.models.${c.modelStatus}`));
  if (c.modelStatus !== "matched") {
    for (const m of c.models) {
      if (m.outsideMicroUsd !== "0" || m.shortMicroUsd !== "0") lines.push(...amountLines(m.agentId + " / " + m.model, m, t));
    }
    for (const o of c.others) {
      if (o.otherMicroUsd !== "0") lines.push("• " + t("receipt.models.other", { agent: o.agentId, amount: usd(o.otherMicroUsd) }));
    }
  }
  if (c.manager && c.manager.ownMicroUsd !== c.manager.runLevelMicroUsd) {
    lines.push(t("receipt.models.manager", { own: usd(c.manager.ownMicroUsd), run: usd(c.manager.runLevelMicroUsd) }));
  }
  return lines;
}

/** A covered run was compared, and any cost beyond receipts is a short step's own lost row write (never more than it is short). */
function deniesCoverage(match: RunMatch, causes: RunCauses | null): boolean {
  // A paid tool, a call without a price, or a model that cost more than its receipts, is outside them.
  if (causes && ((causes.toolMicroUsd ?? "0") !== "0" || (causes.unpricedMicroUsd ?? "0") !== "0" || causes.models.some(m => m.outsideMicroUsd !== "0"))) return true;
  if (!("agents" in match)) return match.status === "pending";
  const sum = (key: "outsideMicroUsd" | "shortMicroUsd") => match.agents.reduce((n, a) => n + BigInt(a[key]), BigInt(0));
  return sum("outsideMicroUsd") + BigInt(match.unassignedMicroUsd) > sum("shortMicroUsd");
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
  if (coverage?.covered && match && deniesCoverage(match, parseRunCauses(usage.causes))) coverage = null;
  const lines = [...coverageLines(coverage, t), ...matchLines(match, t)];
  // An older server sends no causes; without a finished comparison there is nothing to explain.
  if (match && "agents" in match && usage.causes !== undefined && usage.causes !== null) {
    lines.push(...causeLines(agreeingCauses(match, usage.causes, coverage?.unpricedCalls ?? 0), match.status === "differs", t));
  }
  return lines.join("\n");
}

/** Session lookup: the listed-runs coverage block (never a session total). */
export function sessionReceiptExtras(sessionId: string, detail: unknown, t: Translator, enabled = receiptUsageEnabled(), total = false): string[] {
  if (!enabled || !id(sessionId) || !row(detail) || !row(detail.workSessionUsage) ||
      detail.workSessionUsage.sessionId !== sessionId) return [];
  return sessionCoverageLines(parseSessionCoverage(detail.workSessionUsage.coverage), t, total);
}
