
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Only accept a single live step in the same server snapshot. The computer
// suffix is for display only. Never treat it as an address or credential.
export function computerLocation(run: Record<string, unknown>) {
  const a = run.executionAssignment;
  const s = run.workSessionUsage;
  if (run.status !== "RUNNING" || run.executionHost !== "computer" || !run.id ||
      !record(a) || !record(s) || s.version !== "work-session-usage.v1" || s.operation !== "replace" ||
      s.closed !== false || typeof s.sessionId !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s.sessionId) ||
      s.sessionId !== a.sessionId || !Number.isSafeInteger(s.revision) || s.revision !== a.revision ||
      typeof a.revision !== "number" || a.revision < 1 || a.runId !== run.id ||
      !Array.isArray(s.jobs) || s.jobs.filter(j => j?.runId === run.id).length !== 1 ||
      typeof a.computer !== "string" || !/^[a-f0-9]{12}$/.test(a.computer) ||
      typeof a.ttlMs !== "number" || !Number.isInteger(a.ttlMs) || a.ttlMs <= 0 || a.ttlMs > 15000 ||
      !Array.isArray(run.steps)) return null;
  const active = run.steps.filter(step => step?.status === "RUNNING");
  const step = active[0];
  if (active.length !== 1 || !step?.id || step.id !== a.stepId || !record(step) ||
      typeof a.startedAt !== "string" || step.startedAt !== a.startedAt ||
      !Number.isFinite(Date.parse(a.startedAt)) || new Date(a.startedAt).toISOString() !== a.startedAt) return null;
  return { computer: a.computer, ttlMs: a.ttlMs };
}
