// One instance per authorized run and account. Never add snapshots or step estimates.
type Row = Record<string, unknown>;
function row(x: unknown): x is Row {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function count(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}
function label(x: unknown): x is string {
  return typeof x === "string" && !!x && x.trim() === x && !/[\x00-\x1f\u2028-\u202e\u2066-\u2069]/.test(x);
}
function money(x: unknown): x is string {
  return typeof x === "string" && /^(0|[1-9]\d{0,39})$/.test(x);
}
function usd(x: string) {
  const padded = x.padStart(7, "0");
  return "USD " + padded.slice(0, -6) + "." + padded.slice(-6);
}

function models(rows: unknown) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const amounts = new Map<string, bigint>();
  for (const m of rows) {
    if (!row(m) || !label(m.model) || amounts.has(m.model) || !money(m.microUsd)) return null;
    amounts.set(m.model, BigInt(m.microUsd));
  }
  return amounts;
}

function reconcile(id: string, x: unknown) {
  if (!row(x) || !label(id) || x.runId !== id || x.version !== "run-receipts.v1" ||
      x.operation !== "replace" || x.session !== null || x.status !== "partial" ||
      !count(x.revision) || !x.revision || !count(x.pending) || !count(x.cancelled)) return null;
  const s = x.settled;
  if (!row(s) || s.runId !== id || s.version !== "job-agent-cost.v1" || s.status !== "matched" ||
      !money(s.totalMicroUsd) || !count(s.calls) || !s.calls ||
      x.revision !== x.pending + 2 * (x.cancelled + s.calls) || !Array.isArray(s.agents)) return null;
  const totals = models(s.models);
  if (!totals) return null;
  const agents = new Set<string>();
  const byModel = new Map<string, bigint>();
  const lines = [usd(s.totalMicroUsd)];
  let calls = 0, total = BigInt(0);
  for (const a of s.agents) {
    if (!row(a) || !label(a.agentId) || agents.has(a.agentId) || !count(a.calls) || !money(a.microUsd)) return null;
    const parts = models(a.models);
    if (!parts || parts.size > a.calls) return null;
    agents.add(a.agentId);
    calls += a.calls;
    lines.push("• " + a.agentId + "  " + usd(a.microUsd));
    let subtotal = BigInt(0);
    for (const [model, amount] of parts) {
      subtotal += amount;
      byModel.set(model, (byModel.get(model) ?? BigInt(0)) + amount);
      lines.push("    ↳ " + model + "  " + usd(amount.toString()));
    }
    if (subtotal !== BigInt(a.microUsd)) return null;
    total += subtotal;
  }
  if (calls !== s.calls || total !== BigInt(s.totalMicroUsd) || totals.size !== byModel.size) return null;
  for (const [model, value] of totals) if (byModel.get(model) !== value) return null;
  return { revision: x.revision, text: lines.join("\n") };
}

export function runSpend(id: string) {
  let latest: ReturnType<typeof reconcile> = null;
  return (detail: unknown) => {
    const next = row(detail) && detail.id === id && reconcile(id, detail.receiptUsage);
    if (!next || (latest && (next.revision < latest.revision ||
        (next.revision === latest.revision && next.text !== latest.text)))) return null;
    latest = next;
    return next.text;
  };
}
