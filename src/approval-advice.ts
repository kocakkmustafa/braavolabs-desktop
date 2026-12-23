/** ONY-07: what the server knows about a waiting approval, shown on request before a person decides. Information only: it never enables,
 * blocks or sends a decision. Reasons this version does not know are shown by their code. */
import { getLocale, type Translator } from "./i18n";

type Row = Record<string, unknown>;
const row = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);
const micros = (x: unknown): x is string => typeof x === "string" && /^-?\d{1,15}$/.test(x);
const codes = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 40 && x.every(c => typeof c === "string" && /^[a-z_]{1,40}$/.test(c));

export interface ApprovalAdvice {
  approvalId: string;
  restriction: "deny" | "require-approval";
  refusedBy: string[];
  unchecked: string[];
  budget: { state: string; limitMicros: string | null; remainingMicros: string | null; estimateMicros: string | null };
  agentMonth: { state: string; limitMicros: string | null; usedMicros: string | null } | null;
}

/** GET /approvals/:id/advice (pending-advisory.v1). Anything that is not exactly this card's advice is null: a half-read answer must not look like a clean one. */
export function parseApprovalAdvice(id: string, x: unknown): ApprovalAdvice | null {
  if (!row(x) || x.version !== "pending-advisory.v1" || x.authority !== "none" || x.approvalId !== id) return null;
  if (x.restriction !== "deny" && x.restriction !== "require-approval") return null;
  if (!codes(x.refusedBy) || !codes(x.unchecked) || (x.restriction === "deny") !== (x.refusedBy.length > 0)) return null;
  const b = x.budget, m = x.agentMonth;
  const amount = (v: unknown) => v === null || micros(v);
  if (!row(b) || typeof b.state !== "string" || !amount(b.limitMicros) || !amount(b.remainingMicros) || !amount(b.estimateMicros)) return null;
  if (m !== null && (!row(m) || typeof m.state !== "string" || !amount(m.limitMicros) || !amount(m.usedMicros))) return null;
  return {
    approvalId: id, restriction: x.restriction, refusedBy: x.refusedBy, unchecked: x.unchecked,
    budget: { state: b.state, limitMicros: b.limitMicros as string | null, remainingMicros: b.remainingMicros as string | null, estimateMicros: b.estimateMicros as string | null },
    agentMonth: m && { state: m.state as string, limitMicros: m.limitMicros as string | null, usedMicros: m.usedMicros as string | null },
  };
}

const REASONS = new Set(["policy", "paid_calls_off", "agent_paid_off", "run_budget", "call_cap", "step_allowance", "agent_month", "monthly_limit",
  "task_effect", "plan", "provider_key", "rate_limit", "agent_tool_list", "run_stops", "connector_limits"]);

export function approvalAdviceText(a: ApprovalAdvice, t: Translator, locale: string = getLocale()): string {
  const usd = (v: string) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(Number(v) / 1e6);
  const list = (items: string[]) => items.map(c => REASONS.has(c) ? t("advice." + c) : c).join(" · ");
  const lines = [a.refusedBy.length ? t("advice.deny", { 0: list(a.refusedBy) }) : t("advice.ok")];
  const { state, limitMicros, remainingMicros, estimateMicros } = a.budget;
  if (state !== "not_paid") {
    lines.push(limitMicros !== null && remainingMicros !== null && estimateMicros !== null
      ? t("advice.budget", { 0: usd(remainingMicros), 1: usd(limitMicros), 2: usd(estimateMicros) }) : t("advice.budgetUnknown"));
  }
  const m = a.agentMonth;
  if (m) {
    lines.push(m.usedMicros === null || m.state === "unknown" ? t("advice.monthUnknown")
      : m.limitMicros === null ? t("advice.monthFree", { 0: usd(m.usedMicros) })
      : t("advice.month", { 0: usd(m.usedMicros), 1: usd(m.limitMicros) }));
  }
  if (a.unchecked.length) lines.push(t("advice.unchecked", { 0: list(a.unchecked) }));
  lines.push(t("advice.note"));
  return lines.join("\n");
}
